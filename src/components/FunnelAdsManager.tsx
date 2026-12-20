'use client';

import { useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, ArrowUpDown, Folder, LayoutGrid, RectangleHorizontal, X } from 'lucide-react';
import type { FunnelAd } from '@/lib/queries';
import type { ResultLabels } from '@/lib/funnelTotals';
import { cn, formatGBP, formatPercent } from '@/lib/utils';

// The funnel's ads laid out like Meta Ads Manager, so a media buyer reads it the way they
// read Ads Manager: Campaigns → Ad sets → Ads tabs, tick rows to narrow the next tab
// ("Ads for 1 ad set"), click a name to drill straight in. Spend and delivery are Meta's;
// results (opt-ins) and deposits are GHL contacts matched to the ad by their UTM fields.

type Level = 'campaign' | 'adset' | 'ad';
type Row = {
  id: string;
  name: string;
  sub?: string;
  status: string | null;
  thumb?: string | null;
  count?: number;             // children (ad sets in a campaign, ads in an ad set)
  spend: number;
  impressions: number;
  link_clicks: number;
  optins: number;
  deposits: number;
};
type SortKey = 'name' | 'status' | 'optins' | 'cpl' | 'deposits' | 'cpd' | 'spend' | 'impressions' | 'link_clicks' | 'ctr' | 'cpc';

const per = (n: number, d: number) => (d > 0 ? n / d : null);
const metric = (r: Row, k: SortKey): number | string => {
  switch (k) {
    case 'name': return r.name.toLowerCase();
    case 'status': return deliveryOf(r.status).rank;
    case 'cpl': return per(r.spend, r.optins) ?? Infinity;
    case 'cpd': return per(r.spend, r.deposits) ?? Infinity;
    case 'ctr': return per(r.link_clicks, r.impressions) ?? -1;
    case 'cpc': return per(r.spend, r.link_clicks) ?? Infinity;
    default: return r[k];
  }
};

// Meta's effective_status in Ads Manager's words.
function deliveryOf(status: string | null): { label: string; tone: 'on' | 'off' | 'warn' | 'none'; rank: number } {
  switch (status) {
    case 'ACTIVE': return { label: 'Active', tone: 'on', rank: 0 };
    case 'IN_PROCESS': case 'PENDING_REVIEW': case 'PREAPPROVED': return { label: 'In review', tone: 'warn', rank: 1 };
    case 'WITH_ISSUES': return { label: 'With issues', tone: 'warn', rank: 1 };
    case 'DISAPPROVED': return { label: 'Rejected', tone: 'warn', rank: 1 };
    case 'ADSET_PAUSED': return { label: 'Ad set off', tone: 'off', rank: 2 };
    case 'CAMPAIGN_PAUSED': return { label: 'Campaign off', tone: 'off', rank: 2 };
    case 'PAUSED': return { label: 'Off', tone: 'off', rank: 2 };
    case 'ARCHIVED': return { label: 'Archived', tone: 'off', rank: 3 };
    case 'DELETED': return { label: 'Deleted', tone: 'off', rank: 3 };
    default: return { label: '—', tone: 'none', rank: 4 };
  }
}

function sum(rows: Pick<Row, 'spend' | 'impressions' | 'link_clicks' | 'optins' | 'deposits'>[]) {
  const t = { spend: 0, impressions: 0, link_clicks: 0, optins: 0, deposits: 0 };
  for (const r of rows) { t.spend += r.spend; t.impressions += r.impressions; t.link_clicks += r.link_clicks; t.optins += r.optins; t.deposits += r.deposits; }
  return t;
}

export function FunnelAdsManager({ result, ads, noAd, optins }: { result: ResultLabels; ads: FunnelAd[]; noAd: number; optins: number }) {
  const [tab, setTab] = useState<Level>('adset');
  const [selCampaigns, setSelCampaigns] = useState<Set<string>>(new Set());
  const [selAdsets, setSelAdsets] = useState<Set<string>>(new Set());
  const [selAds, setSelAds] = useState<Set<string>>(new Set());
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: 'spend', desc: true });

  const campOf = (a: FunnelAd) => a.campaign_id ?? 'none';
  const setOf = (a: FunnelAd) => a.adset_id ?? 'none';

  // Each level shows what the tabs to its left leave in.
  const levels = useMemo(() => {
    const inCampaigns = ads.filter(a => selCampaigns.size === 0 || selCampaigns.has(campOf(a)));
    const inAdsets = inCampaigns.filter(a => selAdsets.size === 0 || selAdsets.has(setOf(a)));
    const group = (list: FunnelAd[], key: (a: FunnelAd) => string, make: (first: FunnelAd, items: FunnelAd[]) => Omit<Row, 'spend' | 'impressions' | 'link_clicks' | 'optins' | 'deposits'>) => {
      const by = new Map<string, FunnelAd[]>();
      for (const a of list) by.set(key(a), [...(by.get(key(a)) ?? []), a]);
      return [...by.values()].map(items => ({ ...make(items[0], items), ...sum(items) }));
    };
    const campaign: Row[] = group(ads, campOf, (f, items) => ({
      id: campOf(f), name: f.campaign_name ?? (f.campaign_id ? `Campaign ${f.campaign_id}` : 'Campaign unknown'),
      status: f.campaign_status, count: new Set(items.map(setOf)).size,
    }));
    const adset: Row[] = group(inCampaigns, setOf, (f, items) => ({
      id: setOf(f), name: f.adset_name ?? (f.adset_id ? `Ad set ${f.adset_id}` : 'Ad set unknown'),
      sub: f.campaign_name ?? undefined, status: f.adset_status, count: items.length,
    }));
    const ad: Row[] = inAdsets.map(a => ({
      id: a.ad_id, name: a.name ?? `Ad ${a.ad_id}`, sub: a.adset_name ?? undefined, status: a.status, thumb: a.thumbnail_url,
      spend: a.spend, impressions: a.impressions, link_clicks: a.link_clicks, optins: a.optins, deposits: a.deposits,
    }));
    return { campaign, adset, ad };
  }, [ads, selCampaigns, selAdsets]);

  const rows = [...levels[tab]].sort((a, b) => {
    const x = metric(a, sort.key), y = metric(b, sort.key);
    const c = typeof x === 'string' ? x.localeCompare(String(y)) : x - (y as number);
    return sort.desc ? -c : c;
  });
  const sel = tab === 'campaign' ? selCampaigns : tab === 'adset' ? selAdsets : selAds;
  const setSel = tab === 'campaign' ? setSelCampaigns : tab === 'adset' ? setSelAdsets : setSelAds;
  const toggle = (id: string) => setSel(prev => { const n = new Set(prev); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const allOn = rows.length > 0 && rows.every(r => sel.has(r.id));
  const toggleAll = () => setSel(allOn ? new Set() : new Set(rows.map(r => r.id)));

  // Clicking a name opens the next level for just that row, as Ads Manager does.
  const drill = (r: Row) => {
    if (tab === 'campaign') { setSelCampaigns(new Set([r.id])); setSelAdsets(new Set()); setTab('adset'); }
    else if (tab === 'adset') { setSelAdsets(new Set([r.id])); setTab('ad'); }
  };

  const totals = sum(rows);
  const noun = { campaign: ['campaign', 'campaigns'], adset: ['ad set', 'ad sets'], ad: ['ad', 'ads'] }[tab];
  const adsLabel = selAdsets.size ? `Ads for ${selAdsets.size} ad set${selAdsets.size === 1 ? '' : 's'}`
    : selCampaigns.size ? `Ads for ${selCampaigns.size} campaign${selCampaigns.size === 1 ? '' : 's'}` : 'Ads';
  const adsetsLabel = selCampaigns.size ? `Ad sets for ${selCampaigns.size} campaign${selCampaigns.size === 1 ? '' : 's'}` : 'Ad sets';

  const head = (key: SortKey, label: string, sub?: string, right = true) => (
    <th className={cn('whitespace-nowrap px-3 py-2.5 font-semibold', right && 'text-right')}>
      <button onClick={() => setSort(s => ({ key, desc: s.key === key ? !s.desc : key !== 'name' }))} className={cn('inline-flex items-center gap-1 hover:text-fg', sort.key === key && 'text-pink')}>
        {label}
        {sort.key === key ? (sort.desc ? <ArrowDown size={11} /> : <ArrowUp size={11} />) : <ArrowUpDown size={11} className="opacity-40" />}
      </button>
      {sub && <div className="text-[9px] font-normal normal-case tracking-normal text-fg-dim">{sub}</div>}
    </th>
  );

  return (
    <div className="rounded-2xl border border-border bg-surface">
      <div className="flex flex-wrap items-baseline justify-between gap-2 px-6 pt-5">
        <div className="text-sm font-semibold text-fg">Ads</div>
        <div className="text-[11px] text-fg-dim">Results are GHL opt-ins, matched to the ad by the lead&apos;s UTMs · selected dates</div>
      </div>

      {/* Level tabs */}
      <div className="mt-4 flex flex-wrap gap-1 border-b border-border px-4">
        <LevelTab icon={Folder} label="Campaigns" active={tab === 'campaign'} selected={selCampaigns.size} onClick={() => setTab('campaign')} onClear={() => { setSelCampaigns(new Set()); }} />
        <LevelTab icon={LayoutGrid} label={adsetsLabel} active={tab === 'adset'} selected={selAdsets.size} onClick={() => setTab('adset')} onClear={() => setSelAdsets(new Set())} />
        <LevelTab icon={RectangleHorizontal} label={adsLabel} active={tab === 'ad'} selected={selAds.size} onClick={() => setTab('ad')} onClear={() => setSelAds(new Set())} />
      </div>

      <div className="overflow-x-auto">
        <table className="w-full min-w-[1080px] text-sm">
          <thead className="bg-surface-2/50 text-left text-[10px] uppercase tracking-wider text-fg-muted">
            <tr className="border-b border-border">
              <th className="w-10 px-3 py-2.5">
                <input type="checkbox" checked={allOn} onChange={toggleAll} className="h-3.5 w-3.5 accent-pink" aria-label={`Select all ${noun[1]}`} />
              </th>
              {head('name', tab === 'campaign' ? 'Campaign' : tab === 'adset' ? 'Ad set' : 'Ad', undefined, false)}
              {head('status', 'Delivery', undefined, false)}
              {head('optins', 'Results', 'GHL opt-ins')}
              {head('cpl', 'Cost per result', 'Per opt-in')}
              {head('deposits', result.title, 'GHL')}
              {head('cpd', `Cost per ${result.one}`)}
              {head('spend', 'Amount spent')}
              {head('impressions', 'Impressions')}
              {head('link_clicks', 'Link clicks')}
              {head('ctr', 'CTR', 'Link')}
              {head('cpc', 'CPC', 'Link')}
            </tr>
          </thead>
          <tbody>
            {rows.map(r => {
              const d = deliveryOf(r.status);
              const on = sel.has(r.id);
              return (
                <tr key={r.id} className={cn('border-b border-border/50 transition-colors', on ? 'bg-pink/5' : 'hover:bg-surface-2/50')}>
                  <td className="px-3 py-2.5">
                    <input type="checkbox" checked={on} onChange={() => toggle(r.id)} className="h-3.5 w-3.5 accent-pink" aria-label={`Select ${r.name}`} />
                  </td>
                  <td className="max-w-[340px] px-3 py-2">
                    <div className="flex items-center gap-3">
                      {tab === 'ad' && (r.thumb ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={r.thumb} alt="" className="h-10 w-10 shrink-0 rounded-md border border-border object-cover" onError={e => { e.currentTarget.style.visibility = 'hidden'; }} />
                      ) : <div className="h-10 w-10 shrink-0 rounded-md border border-border bg-surface-2" />)}
                      <div className="min-w-0">
                        {tab === 'ad' ? (
                          <div className="truncate font-medium text-fg" title={r.name}>{r.name}</div>
                        ) : (
                          <button onClick={() => drill(r)} className="block max-w-full truncate text-left font-medium text-fg hover:text-pink hover:underline" title={`Open ${tab === 'campaign' ? 'its ad sets' : 'its ads'}`}>{r.name}</button>
                        )}
                        <div className="truncate text-[11px] text-fg-dim">
                          {tab === 'campaign' ? `${r.count} ad set${r.count === 1 ? '' : 's'}` : tab === 'adset' ? `${r.count} ad${r.count === 1 ? '' : 's'}${r.sub ? ` · ${r.sub}` : ''}` : r.sub}
                        </div>
                      </div>
                    </div>
                  </td>
                  <td className="whitespace-nowrap px-3 py-2.5">
                    <span className="inline-flex items-center gap-1.5 text-xs text-fg">
                      <span className={cn('h-2 w-2 rounded-full', d.tone === 'on' ? 'bg-green' : d.tone === 'warn' ? 'bg-yellow' : d.tone === 'off' ? 'bg-fg-dim' : 'bg-transparent')} />
                      {d.label}
                    </span>
                  </td>
                  <Figures r={r} />
                </tr>
              );
            })}
          </tbody>
          <tfoot>
            <tr className="bg-surface-2/40 text-fg">
              <td />
              <td className="px-3 py-2.5 text-xs font-semibold" colSpan={2}>
                Results from {rows.length} {rows.length === 1 ? noun[0] : noun[1]}
              </td>
              <Figures r={{ ...totals, id: 'total', name: '', status: null }} strong />
            </tr>
          </tfoot>
        </table>
      </div>

      {noAd > 0 && (
        <p className="px-6 py-3 text-[11px] text-fg-dim">
          {noAd} of {optins} opt-in{optins === 1 ? '' : 's'} carr{noAd === 1 ? 'ies' : 'y'} no ad id in GHL (no UTMs), so {noAd === 1 ? "it isn't" : "they aren't"} in any row above.
        </p>
      )}
    </div>
  );
}

function Figures({ r, strong }: { r: Row; strong?: boolean }) {
  const money = (v: number | null) => formatGBP(v, { decimals: 2 });
  const n = (v: number) => new Intl.NumberFormat('en-GB').format(v);
  const ctr = per(r.link_clicks, r.impressions);
  const cell = cn('whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums', strong && 'font-semibold');
  return (
    <>
      <td className={cn(cell, 'font-semibold', r.optins > 0 ? 'text-pink' : 'text-fg-dim')}>{r.optins > 0 ? n(r.optins) : '—'}</td>
      <td className={cn(cell, 'text-fg')}>{money(per(r.spend, r.optins))}</td>
      <td className={cn(cell, 'font-semibold', r.deposits > 0 ? 'text-green' : 'text-fg-dim')}>{r.deposits > 0 ? n(r.deposits) : '—'}</td>
      <td className={cn(cell, 'text-fg')}>{money(per(r.spend, r.deposits))}</td>
      <td className={cn(cell, 'text-fg')}>{money(r.spend)}</td>
      <td className={cn(cell, 'text-fg-muted')}>{n(r.impressions)}</td>
      <td className={cn(cell, 'text-fg-muted')}>{n(r.link_clicks)}</td>
      <td className={cn(cell, 'text-fg-muted')}>{formatPercent(ctr == null ? null : ctr * 100, 2)}</td>
      <td className={cn(cell, 'text-fg-muted')}>{money(per(r.spend, r.link_clicks))}</td>
    </>
  );
}

function LevelTab({ icon: Icon, label, active, selected, onClick, onClear }: {
  icon: typeof Folder; label: string; active: boolean; selected: number; onClick: () => void; onClear: () => void;
}) {
  return (
    <div className={cn('-mb-px flex items-center gap-2 border-b-2 px-3 py-2.5 text-sm', active ? 'border-pink text-fg' : 'border-transparent text-fg-muted hover:text-fg')}>
      <button onClick={onClick} className="inline-flex items-center gap-2 font-semibold">
        <Icon size={15} className={active ? 'text-pink' : ''} />
        {label}
      </button>
      {selected > 0 && (
        <span className="inline-flex items-center gap-1 rounded-md bg-pink px-1.5 py-0.5 text-[11px] font-semibold text-white">
          {selected} selected
          <button onClick={onClear} aria-label={`Clear ${label} selection`} className="rounded hover:bg-white/20"><X size={12} /></button>
        </span>
      )}
    </div>
  );
}
