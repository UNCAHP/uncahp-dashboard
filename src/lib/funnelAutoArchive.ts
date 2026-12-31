import { graphGet } from './metaGraph';
import { getActiveOffers } from './offers';
import { supabaseAdmin } from './supabase';

// Funnels follow their Meta campaigns (hourly, /api/cron/funnel-status):
//  - an active funnel is archived once NONE of its mapped campaigns has an ad running.
//    A campaign that is switched on but has every ad or ad set paused counts as off.
//  - a failed payment stops every ad in the account while the ads still say ACTIVE, so an
//    unsettled ad account counts as nothing running, until the balance is paid.
//  - a funnel this job archived (auto_archived) is restored when one of its campaigns has
//    an ad running again. A funnel archived by hand is never touched.
//  - funnels with no mapped campaigns (organic) are skipped, and so is any funnel with a
//    campaign Meta wouldn't answer for (no access, outage): nothing changes on a guess.
//
// Meta has no notification for a campaign being switched off, hence the polling.

const GRAPH = 'https://graph.facebook.com/v21.0';
// Ad statuses that mean the ad is running or about to (in review straight after launch).
const RUNNING = ['ACTIVE', 'IN_PROCESS', 'PENDING_REVIEW', 'PREAPPROVED', 'WITH_ISSUES'];

// Ad account status "unsettled": Meta has stopped the account's ads over an unpaid balance.
const ACCOUNT_UNSETTLED = 3;

export type FunnelStatusChange = { id: string; name: string; to: 'archived' | 'active' };
export type FunnelStatusResult = {
  ok: boolean;
  error?: string;
  checked: number;
  changes: FunnelStatusChange[];
  unknown: { name: string; error: string }[];   // left alone: Meta didn't answer for a campaign
};

type Row = { id: string; client_id: string; name: string | null; status: string; meta_campaign_ids: unknown; auto_archived: boolean };

// true = an ad is running, false = none is, string = Meta's error (state unknown).
async function campaignRunning(campaignId: string, token: string): Promise<boolean | string> {
  const filter = encodeURIComponent(JSON.stringify(RUNNING));
  const j = await graphGet<{ id: string }>(`${GRAPH}/${campaignId}/ads?effective_status=${filter}&fields=id&limit=1&access_token=${token}`);
  if (j.error) return j.error.message ?? 'Meta API error';
  return (j.data ?? []).length > 0;
}

// true = the account's ads are stopped over a payment, false = not, string = Meta's error.
async function accountUnsettled(accountId: string, token: string): Promise<boolean | string> {
  const id = `act_${accountId.replace(/^act_/, '')}`;
  const j = await graphGet<never>(`${GRAPH}/${id}?fields=account_status&access_token=${token}`) as { account_status?: number; error?: { message?: string } };
  if (j.error) return j.error.message ?? 'Meta API error';
  return j.account_status === ACCOUNT_UNSETTLED;
}

export async function syncFunnelStatuses({ dryRun = false } = {}): Promise<FunnelStatusResult> {
  const token = process.env.META_ACCESS_TOKEN;
  if (!token) return { ok: false, error: 'META_ACCESS_TOKEN is not set', checked: 0, changes: [], unknown: [] };

  const [first, { data: clients, error: cErr }] = await Promise.all([
    supabaseAdmin.from('funnels').select('id, client_id, name, status, meta_campaign_ids, auto_archived'),
    supabaseAdmin.from('clients').select('ghl_location_id, status, meta_ad_account_id'),
  ]);
  let { data: funnels, error } = first;
  // Before migration 0026 nothing was auto-archived. (Writes still fail without it, so the
  // job changes nothing until the migration runs; a dry run works.)
  if (error && /auto_archived/.test(error.message)) {
    const fb = await supabaseAdmin.from('funnels').select('id, client_id, name, status, meta_campaign_ids');
    funnels = (fb.data ?? []).map(f => ({ ...f, auto_archived: false }));
    error = fb.error;
  }
  if (error) return { ok: false, error: error.message, checked: 0, changes: [], unknown: [] };
  if (cErr) return { ok: false, error: cErr.message, checked: 0, changes: [], unknown: [] };
  const activeClients = new Set((clients ?? []).filter(c => c.status !== 'archived').map(c => c.ghl_location_id));

  // Active funnels may be archived; auto-archived funnels of active clients may come back.
  const candidates = ((funnels ?? []) as Row[]).filter(f =>
    Array.isArray(f.meta_campaign_ids) && f.meta_campaign_ids.length > 0
    && (f.status === 'active' || (f.status === 'archived' && f.auto_archived && activeClients.has(f.client_id))));

  // Each campaign asked once, a few at a time.
  const ids = [...new Set(candidates.flatMap(f => f.meta_campaign_ids as string[]))];
  const state = new Map<string, boolean | string>();
  for (let i = 0; i < ids.length; i += 5) {
    const batch = ids.slice(i, i + 5);
    const res = await Promise.all(batch.map(id => campaignRunning(id, token)));
    batch.forEach((id, k) => state.set(id, res[k]));
  }

  // And each client's ad account, for payment failures.
  const accountOf = new Map((clients ?? []).filter(c => c.meta_ad_account_id).map(c => [c.ghl_location_id as string, String(c.meta_ad_account_id)]));
  const accounts = [...new Set(candidates.map(f => accountOf.get(f.client_id)).filter((a): a is string => !!a))];
  const unsettled = new Map<string, boolean | string>();
  for (let i = 0; i < accounts.length; i += 5) {
    const batch = accounts.slice(i, i + 5);
    const res = await Promise.all(batch.map(a => accountUnsettled(a, token)));
    batch.forEach((a, k) => unsettled.set(a, res[k]));
  }

  const changes: FunnelStatusChange[] = [];
  const unknown: FunnelStatusResult['unknown'] = [];
  for (const f of candidates) {
    const s = (f.meta_campaign_ids as string[]).map(id => state.get(id));
    const name = f.name ?? f.id;
    const stopped = unsettled.get(accountOf.get(f.client_id) ?? '');
    // Account state unknown: don't bring a funnel back that may be hidden over a payment.
    if (typeof stopped === 'string' && f.status === 'archived') { unknown.push({ name, error: stopped }); continue; }
    const running = stopped !== true && s.some(v => v === true);
    const failed = stopped === true ? undefined : s.find((v): v is string => typeof v === 'string');
    if (f.status === 'active' && !running) {
      if (failed) { unknown.push({ name, error: failed }); continue; }
      changes.push({ id: f.id, name, to: 'archived' });
    } else if (f.status === 'archived' && running) {
      changes.push({ id: f.id, name, to: 'active' });
    }
  }

  if (!dryRun) {
    for (const c of changes) {
      const now = new Date().toISOString();
      const patch = c.to === 'archived'
        ? { status: 'archived', archived_at: now, auto_archived: true }
        : { status: 'active', archived_at: null, auto_archived: false };
      // Only if nobody changed it meanwhile.
      const { error: uErr } = await supabaseAdmin.from('funnels').update(patch)
        .eq('id', c.id).eq('status', c.to === 'archived' ? 'active' : 'archived');
      if (uErr) return { ok: false, error: uErr.message, checked: candidates.length, changes, unknown };
    }
  }
  return { ok: true, checked: candidates.length, changes, unknown };
}

// ─── New funnels for live landing-page campaigns ─────────────────────────────────────
// A live campaign (as on the Offers page) that sends people to a landing page and isn't
// in ANY funnel, active or archived, gets a funnel marked needs_setup: client, campaign
// and landing page filled in, tags and payment sources left for a person to add.
// Campaigns of one client that share a landing page go into the same new funnel.
// A campaign that isn't really a funnel is dismissed by setting its funnel inactive (an
// archived funnel still holds the campaign, so it isn't added again). Deleting it would
// bring it back within the hour.

export type FunnelAdded = { client_id: string; name: string; campaigns: string[]; url: string };

const pageKey = (u: string) => {
  try { const x = new URL(u); return `${x.host}${x.pathname}`.replace(/\/+$/, '').toLowerCase(); }
  catch { return u.trim().toLowerCase(); }
};

export async function addMissingFunnels({ dryRun = false } = {}): Promise<{ ok: boolean; error?: string; added: FunnelAdded[] }> {
  const today = new Date().toISOString().slice(0, 10);
  const since = new Date(Date.now() - 6 * 86_400_000).toISOString().slice(0, 10);
  const [{ offers }, { data: funnels, error }] = await Promise.all([
    getActiveOffers({ since, until: today } as Parameters<typeof getActiveOffers>[0]),
    supabaseAdmin.from('funnels').select('meta_campaign_ids'),
  ]);
  if (error) return { ok: false, error: error.message, added: [] };
  const mapped = new Set((funnels ?? []).flatMap(f => (Array.isArray(f.meta_campaign_ids) ? f.meta_campaign_ids : []) as string[]));

  const groups = new Map<string, FunnelAdded & { spend: number }>();
  for (const o of offers) {
    if ((o.destination !== 'page' && o.destination !== 'both') || !o.links.length || mapped.has(o.campaignId)) continue;
    const key = `${o.clientId}|${pageKey(o.links[0])}`;
    const g = groups.get(key);
    if (!g) groups.set(key, { client_id: o.clientId, name: o.name, campaigns: [o.campaignId], url: o.links[0], spend: o.spend });
    else {
      g.campaigns.push(o.campaignId);
      if (o.spend > g.spend) { g.name = o.name; g.spend = o.spend; }   // named after the biggest campaign
    }
  }
  const added: FunnelAdded[] = [...groups.values()].map(g => ({ client_id: g.client_id, name: g.name, campaigns: g.campaigns, url: g.url }));
  if (!dryRun) {
    for (const g of added) {
      const { error: iErr } = await supabaseAdmin.from('funnels').insert({
        client_id: g.client_id,
        name: g.name,
        status: 'active',
        needs_setup: true,
        optin_tags: [], deposit_tags: [], deposit_sources: [], setter_sources: [],
        meta_campaign_ids: g.campaigns,
        pages: [{ name: 'Landing Page', url: g.url }],
      });
      if (iErr) return { ok: false, error: iErr.message, added };
    }
  }
  return { ok: true, added };
}
