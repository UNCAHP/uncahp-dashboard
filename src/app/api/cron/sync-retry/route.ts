import { supabaseAdmin } from '@/lib/supabase';
import { isTemporary } from '@/lib/metaGraph';

// Morning catch-up (Vercel Cron, 40 minutes after the daily sync). Any client whose part
// of today's run failed, or hit a temporary error on Meta's or GHL's side, is synced
// again, so one bad minute at 06:00 doesn't leave the Offers page and funnels a day
// behind. Errors a retry can't fix (missing permissions, bad tokens) are left alone:
// they show in the run's log until someone fixes the access.
export const maxDuration = 300;
export const dynamic = 'force-dynamic';

const PERMANENT = /permission|not authori[sz]ed|scope|#200|invalid (oauth|token)|token.*(expired|invalid)|no ghl key/i;

export async function GET(req: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || req.headers.get('authorization') !== `Bearer ${secret}`) {
    return new Response('Unauthorized', { status: 401 });
  }
  const since = new Date(Date.now() - 6 * 3600_000).toISOString();
  const { data: run } = await supabaseAdmin.from('sync_runs').select('id, started_at')
    .gte('started_at', since).order('started_at', { ascending: false }).limit(1).maybeSingle();
  if (!run) return Response.json({ ok: true, retried: [], note: 'no run in the last 6 hours' });

  const { data: rows } = await supabaseAdmin.from('sync_run_clients')
    .select('client_id, client_name, finished_at, ok, error').eq('run_id', (run as { id: string }).id);
  const retry = ((rows ?? []) as { client_id: string; client_name: string | null; finished_at: string | null; ok: boolean | null; error: string | null }[])
    .filter(r => !r.client_id.startsWith('__step:'))
    .filter(r => {
      if (!r.finished_at || r.ok === false) return true;        // crashed or fully failed
      if (!r.error) return false;
      // Only retry when at least one of its errors is temporary.
      return r.error.split(' · ').some(e => !PERMANENT.test(e) && isTemporary({ message: e }));
    });
  if (retry.length === 0) return Response.json({ ok: true, retried: [] });

  const origin = new URL(req.url).origin;
  const headers: Record<string, string> = { authorization: `Bearer ${secret}` };
  if (process.env.VERCEL_AUTOMATION_BYPASS_SECRET) headers['x-vercel-protection-bypass'] = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
  // Same fan-out as the daily dispatcher: one invocation per client, waiting a minute at
  // most; the rest finish in the background.
  const settled = await Promise.allSettled(retry.map(r =>
    fetch(`${origin}/api/cron/sync-client?loc=${encodeURIComponent(r.client_id)}`, { headers, signal: AbortSignal.timeout(60_000) })
      .then(async res => {
        const j = await res.json().catch(() => ({})) as { ok?: boolean; meta?: { error?: string }; ghl?: { error?: string }; calls?: { error?: string } };
        return { client: r.client_name ?? r.client_id, before: r.error, ok: !!j.ok, after: [j.meta?.error, j.ghl?.error, j.calls?.error].filter(Boolean).join(' · ') || null };
      })));
  const results = settled.map((s, i) => (s.status === 'fulfilled' ? s.value : { client: retry[i].client_name ?? retry[i].client_id, before: retry[i].error, ok: null, after: 'still running' }));
  console.log('[cron] sync retry:', JSON.stringify(results));
  return Response.json({ ok: true, retried: results });
}
