'use client';

import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState, useTransition } from 'react';
import { createPortal } from 'react-dom';
import { toast } from 'sonner';
import { NavLink } from '@/components/NavProgress';
import {
  Loader2, RefreshCw, ArrowLeft, ChevronRight, ChevronLeft, ChevronDown, ChevronUp, Users, PhoneOutgoing, Phone, Moon, CalendarCheck, CalendarDays, Zap, ExternalLink,
} from 'lucide-react';
import type { ClientOption } from '@/lib/queries';
import type { ClientSpeed, ClientSpeedRow, SetterCard, ShiftRow, LeadEval, SetterSchedule, ScheduleLead } from '@/lib/csrMetrics';
import type { BookingsBoard, AccountBookings, BookingCount } from '@/lib/csrBookings';
import type { CallActivity, CallDay } from '@/lib/csrCalls';
import { SPEED_TO_LEAD_MINUTES, SPEED_DAY_START, CALENDAR_SETTERS, CSR_SETTERS, SPEED_TARGET_PCT, SPEED_TARGET_TEXT, SPEED_WINDOW_TEXT, TEAM_SPEED_EXCLUDES, TEAM_SPEED_EXCLUDED_NAMES, isTrackedSetter } from '@/lib/csrConstants';
import { syncClientCallsAction, syncSheetAction } from '@/app/actions/sync';
import { useRouter } from 'next/navigation';
import { clientInitials, clientColor } from '@/lib/clientVisuals';
import { InfoTip } from '@/components/InfoTip';
import { Tooltip } from '@/components/Tooltip';
import { cn, formatNumber } from '@/lib/utils';

export type CallOverviewRow = { client: ClientOption; row: ClientSpeedRow };
export type CallDetail = { client: ClientOption; speed: ClientSpeed };
// Whose dashboard is open: the whole team, or one setter (lowercased first name).
export type CsrKey = 'team' | string;
export type CsrPart = 'bookings' | 'stl' | 'calls' | 'schedule';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const fmtDay = (iso: string): string => {
  const [y, m, d] = iso.split('-').map(Number);
  return `${DOW[new Date(Date.UTC(y, m - 1, d)).getUTCDay()]} ${d} ${MONTHS[m - 1]}`;
};
const fmtShort = (iso: string): string => {
  const [, m, d] = iso.split('-').map(Number);
  return `${d} ${MONTHS[m - 1]}`;
};
const fmtClock = (iso: string): string =>
  new Date(iso).toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hour12: false });
const pct = (v: number | null) => (v == null ? '—' : `${v}%`);
const rateOf = (n: number, d: number) => (d ? +((100 * n) / d).toFixed(1) : null);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const setterLabel = (key: string | null): string =>
  key ? (CSR_SETTERS.find(s => s.key === key)?.label ?? key.charAt(0).toUpperCase() + key.slice(1)) : 'Self booking';
const personLabel = (key: CsrKey) => (key === 'team' ? 'CSR Team' : setterLabel(key));
const teamSpeedNote = TEAM_SPEED_EXCLUDED_NAMES ? `Team rate leaves out ${TEAM_SPEED_EXCLUDED_NAMES}` : '';
const selfBookedNote = (n: number) => (n ? `${n} self-booked within ${SPEED_TO_LEAD_MINUTES}m, not counted` : '');
const signed = (n: number) => (n > 0 ? `+${n}` : `${n}`);
const num1 = (n: number) => (Number.isInteger(n) ? `${n}` : n.toFixed(1));
// The lead's contact in GHL, where the conversation and call history live.
const ghlContact = (locationId: string, contactId: string) =>
  `https://app.gohighlevel.com/v2/location/${encodeURIComponent(locationId)}/contacts/detail/${encodeURIComponent(contactId)}`;

// Colour + status come straight from the rate against the single 70% standard.
const onTarget = (v: number | null) => v != null && v >= SPEED_TARGET_PCT;
const speedText = (v: number | null) => (v == null ? 'text-fg-dim' : onTarget(v) ? 'text-green' : 'text-red');
const TierChip = ({ v }: { v: number | null }) =>
  v == null ? null
    : <span className={cn('inline-block rounded-md px-2 py-0.5 text-[10px] font-semibold', onTarget(v) ? 'bg-green/15 text-green' : 'bg-red/15 text-red')}>{onTarget(v) ? 'On target' : 'Below target'}</span>;

const DEFINITION = `A new lead = a contact with a campaign REF tag (e.g. dlc-ec-01-aug26) and a phone number, on an account assigned to a setter who was working that day per the daily Start of Day check-in. Covers aren't tracked: leads on a colleague's accounts don't count for anyone. ${SPEED_WINDOW_TEXT} Test submissions are left out, and so are leads that paid a deposit within 30 min before anyone called them. Attempted = an outbound dial within ${SPEED_TO_LEAD_MINUTES} min, answered or not — the scored KPI. Connected = a completed call of 60s+ in that window. A lead nobody phoned counts as a miss. ${SPEED_TARGET_TEXT}`;

// ─── Speed to Lead, rolled up for whoever's dashboard is open ────────────────

type SpeedTotals = { leads: number; attempted: number; connected: number; never: number; selfBooked: number; pct: number | null };

function speedFor(key: CsrKey, setters: SetterCard[]): SpeedTotals {
  if (key === 'team') {
    // Every lead belongs to exactly one setter's card (the one responsible for it), so the
    // cards add up to the team, minus the setters left out of the team rate.
    const t = setters.filter(c => !TEAM_SPEED_EXCLUDES.includes(c.csr)).reduce((a, c) => ({
      leads: a.leads + c.leads, attempted: a.attempted + c.attempted, connected: a.connected + c.connected, never: a.never + c.neverCalled, selfBooked: a.selfBooked + c.selfBooked,
    }), { leads: 0, attempted: 0, connected: 0, never: 0, selfBooked: 0 });
    return { ...t, pct: rateOf(t.attempted, t.leads) };
  }
  const s = setters.find(x => x.csr === key);
  if (!s) return { leads: 0, attempted: 0, connected: 0, never: 0, selfBooked: 0, pct: null };
  return { leads: s.leads, attempted: s.attempted, connected: s.connected, never: s.neverCalled, selfBooked: s.selfBooked, pct: s.pct };
}

// ─── Bookings, rolled up for a set of accounts ───────────────────────────────
// Booked counts every account. Target, pace and status only count accounts that have a
// target set — an account without one can't be on or off track.

type BookingTotals = {
  range: BookingCount;
  week: BookingCount;
  target: number;        // targets for the selected dates, summed over accounts that have one
  weekTarget: number;
  rangePace: number;     // that target pro rata up to today
  weekPace: number;
  bookedTargeted: number;     // bookings in range on accounts with a target
  weekBookedTargeted: number;
  withTarget: number;
  accounts: number;
};

function bookingsFor(accounts: AccountBookings[]): BookingTotals {
  const add = (a: BookingCount, b: BookingCount): BookingCount => ({ total: a.total + b.total, manual: a.manual + b.manual, lp: a.lp + b.lp, split: a.split + b.split });
  const zero: BookingCount = { total: 0, manual: 0, lp: 0, split: 0 };
  const t: BookingTotals = { range: zero, week: zero, target: 0, weekTarget: 0, rangePace: 0, weekPace: 0, bookedTargeted: 0, weekBookedTargeted: 0, withTarget: 0, accounts: accounts.filter(a => !a.cover).length };
  for (const a of accounts) {
    t.range = add(t.range, a.range);
    t.week = add(t.week, a.week);
    if (a.rangeTarget == null) continue;
    t.withTarget++;
    t.target += a.rangeTarget;
    t.weekTarget += a.weekTarget ?? 0;
    t.rangePace += a.rangePace ?? 0;
    t.weekPace += a.weekPace ?? 0;
    t.bookedTargeted += a.range.total;
    t.weekBookedTargeted += a.week.total;
  }
  return t;
}

// Team: every tab combined. A setter: their own tab only (csrBookings header).
const accountsFor = (board: BookingsBoard, key: CsrKey): AccountBookings[] =>
  key === 'team' ? board.accounts : board.setters?.[key] ?? [];

type Track = 'on' | 'off' | 'none';
const trackOf = (booked: number, pace: number | null, hasTarget: boolean): Track =>
  !hasTarget || pace == null ? 'none' : booked >= Math.floor(pace) ? 'on' : 'off';
const TrackChip = ({ t }: { t: Track }) =>
  t === 'none' ? <span className="inline-block rounded-md bg-border px-2 py-0.5 text-[10px] font-semibold text-fg-dim">No target</span>
    : <span className={cn('inline-block rounded-md px-2 py-0.5 text-[10px] font-semibold', t === 'on' ? 'bg-green/15 text-green' : 'bg-red/15 text-red')}>{t === 'on' ? 'On track' : 'Off track'}</span>;

// Progress towards a target, with a tick where the pace says bookings should be by now.
function TargetBar({ booked, target, pace, className }: { booked: number; target: number; pace: number; className?: string }) {
  const max = Math.max(target, booked, 1);
  const on = booked >= Math.floor(pace);
  return (
    <div className={cn('relative h-2.5 w-full rounded-full bg-surface-2', className)}>
      <div className={cn('h-full rounded-full transition-[width] duration-500 ease-out', on ? 'bg-green' : 'bg-red')} style={{ width: `${(Math.min(booked, max) / max) * 100}%` }} />
      {target > 0 && pace < target && (
        <Tooltip always label={`Pace for today: ${num1(pace)} of ${target}`} className="absolute -top-1 h-4.5 w-1 -translate-x-1/2" style={{ left: `${(pace / max) * 100}%` }}>
          <div className="h-full w-full rounded-full bg-fg/70" />
        </Tooltip>
      )}
    </div>
  );
}

// LP vs manual, as a share of the bookings whose split is known.
function SplitBar({ c, className }: { c: BookingCount; className?: string }) {
  if (c.split === 0) return <span className={cn('text-[11px] text-fg-dim', className)}>{c.total ? 'Split not logged' : '—'}</span>;
  const lpPct = Math.round((100 * c.lp) / c.split);
  return (
    <Tooltip always label={`${c.lp} LP · ${c.manual} manual (${lpPct}% LP)`} className={cn('block', className)}>
      <div className="flex h-1.5 w-full gap-0.5 overflow-hidden rounded-full">
        {c.lp > 0 && <div className="h-full rounded-full bg-pink" style={{ width: `${(c.lp / c.split) * 100}%` }} />}
        {c.manual > 0 && <div className="h-full rounded-full bg-secondary" style={{ width: `${(c.manual / c.split) * 100}%` }} />}
      </div>
      <div className="mt-1 flex justify-between font-mono text-[10px] tabular-nums text-fg-muted">
        <span><span className="text-pink">{c.lp}</span> LP</span>
        <span><span className="text-secondary">{c.manual}</span> MAN</span>
      </div>
    </Tooltip>
  );
}

// "October" for a whole month, "October to date" for this month so far, otherwise the dates.
function periodLabel(since: string, until: string): string {
  const [y, m] = since.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  if (since.endsWith('-01') && until.slice(0, 7) === since.slice(0, 7)) {
    const name = MONTHS_LONG[m - 1];
    return Number(until.slice(8)) === last ? name : `${name} 1–${Number(until.slice(8))}`;
  }
  return since === until ? fmtShort(since) : `${fmtShort(since)} – ${fmtShort(until)}`;
}

function syncNote(board: BookingsBoard): string {
  const h = board.syncAgeHours;
  if (h == null) return 'Tracker sheet not synced yet';
  const m = Math.floor(h * 60);
  return `Tracker sheet synced ${m < 1 ? 'just now' : m < 60 ? `${m} min` : h < 24 ? `${Math.floor(h)}h` : `${Math.floor(h / 24)}d`} ago`;
}

// ─── The dashboard ───────────────────────────────────────────────────────────

export function CsrDashboardView({
  visible, csr, part, overview, detail, setters, leads, calls, schedule, bookings, clients, since, until,
}: {
  visible: CsrKey[] | null;       // dashboards this user may open; null = all
  csr: CsrKey | null;
  part: CsrPart | null;
  overview: CallOverviewRow[];
  detail: CallDetail | null;
  setters: SetterCard[];
  leads: LeadEval[];
  calls: CallActivity;
  schedule: SetterSchedule | null; // only on the schedule breakdown
  bookings: BookingsBoard;
  clients: ClientOption[];
  since: string;
  until: string;
}) {
  const href = (next: { csr?: CsrKey | null; part?: CsrPart | null; client?: string | null }) => {
    const p = new URLSearchParams({ view: 'calls', since, until });
    if (next.csr) p.set('csr', next.csr);
    if (next.part) p.set('part', next.part);
    if (next.client) p.set('client', next.client);
    return `/?${p.toString()}`;
  };

  const monthName = periodLabel(bookings.since, bookings.until);
  const crumbs: { label: string; href: string }[] = [];
  if (csr) crumbs.push({ label: 'CSR Dashboard', href: href({}) });
  if (csr && (part || detail)) crumbs.push({ label: personLabel(csr), href: href({ csr }) });
  if (csr && part && detail) crumbs.push({ label: part === 'bookings' ? 'Bookings' : part === 'calls' ? 'Calls made' : part === 'schedule' ? 'Schedule' : 'Speed to Lead', href: href({ csr, part }) });

  let body: React.ReactNode;
  if (detail) body = <Detail row={detail} />;
  else if (!csr) body = <Home visible={visible} setters={setters} calls={calls} bookings={bookings} monthName={monthName} href={href} />;
  else if (part === 'schedule') body = schedule ? <Schedule schedule={schedule} clients={clients} /> : null;
  else if (part === 'calls') body = <CallsMade csr={csr} calls={calls} clients={clients} since={since} until={until} />;
  else if (part === 'bookings') body = <BookingsAccounts csr={csr} bookings={bookings} clients={clients} monthName={monthName} />;
  else if (part === 'stl') body = <SpeedAccounts csr={csr} overview={overview} setters={setters} leads={leads} clients={clients} detailHref={id => href({ csr, part, client: id })} />;
  else body = <Person csr={csr} setters={setters} calls={calls} bookings={bookings} monthName={monthName} href={href} />;

  const heading = detail ? detail.client.client_name
    : !csr ? 'CSR Dashboard'
    : part === 'bookings' ? `${personLabel(csr)} · Bookings`
    : part === 'stl' ? `${personLabel(csr)} · Speed to Lead`
    : part === 'calls' ? `${personLabel(csr)} · Calls made`
    : part === 'schedule' ? `${personLabel(csr)} · Schedule`
    : personLabel(csr);

  return (
    <div className="space-y-6 p-8">
      <div>
        {crumbs.length > 0 && (
          <nav aria-label="Breadcrumb" className="mb-2 flex flex-wrap items-center gap-1 text-xs font-medium text-fg-muted">
            <ArrowLeft size={13} className="mr-0.5" />
            {crumbs.map((c, i) => (
              <Fragment key={c.href}>
                {i > 0 && <ChevronRight size={12} className="text-fg-dim" />}
                <NavLink href={c.href} className="rounded transition-colors hover:text-pink">{c.label}</NavLink>
              </Fragment>
            ))}
          </nav>
        )}
        {!detail && <h1 className="text-3xl font-bold tracking-tight text-fg">{heading}</h1>}
        {!csr && !detail && <p className="mt-1 text-sm text-fg-muted">Bookings against target, Speed to Lead and calls made, for the team and each setter.</p>}
      </div>
      {body}
    </div>
  );
}

// ─── Home: the team and each setter, one card each ───────────────────────────

function Home({ visible, setters, calls, bookings, monthName, href }: {
  visible: CsrKey[] | null;
  setters: SetterCard[]; calls: CallActivity; bookings: BookingsBoard; monthName: string;
  href: (n: { csr?: CsrKey | null; part?: CsrPart | null }) => string;
}) {
  const people: CsrKey[] = ['team', ...CSR_SETTERS.map(s => s.key)].filter(k => !visible || visible.includes(k));
  return (
    <div className="grid gap-5 md:grid-cols-2 2xl:grid-cols-4">
      {people.map(key => {
        const accounts = accountsFor(bookings, key);
        const b = bookingsFor(accounts);
        const s = speedFor(key, setters);
        const c = callTotals(callsFor(calls, key));
        const hasTarget = b.withTarget > 0;
        return (
          <NavLink key={key} href={href({ csr: key })}
            className={cn('group flex flex-col rounded-2xl border bg-surface p-6 transition-colors hover:border-pink/50', key === 'team' ? 'border-pink/30' : 'border-border')}>
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-xl font-bold tracking-tight text-fg">{personLabel(key)}</h2>
                <p className="mt-0.5 text-xs text-fg-muted">{key === 'team' ? 'All accounts combined' : plural(accounts.filter(a => !a.cover).length, 'account')}</p>
              </div>
              <ChevronRight size={18} className="mt-1 text-fg-dim transition-transform group-hover:translate-x-0.5 group-hover:text-pink" />
            </div>

            <div className="mt-6 border-t border-border pt-4">
              <div className="flex items-center justify-between gap-2 text-[11px] font-semibold uppercase tracking-wider text-fg-muted">
                <span className="inline-flex items-center gap-1.5"><CalendarCheck size={12} className="text-pink" /> Bookings · {monthName}</span>
                <TrackChip t={trackOf(b.bookedTargeted, b.rangePace, hasTarget)} />
              </div>
              <div className="mt-2 flex items-baseline gap-1.5">
                <span className="font-mono text-3xl font-bold tabular-nums text-fg">{b.range.total}</span>
                {hasTarget && <span className="font-mono text-sm tabular-nums text-fg-muted">/ {Math.round(b.target)}</span>}
              </div>
              {hasTarget && <TargetBar booked={b.bookedTargeted} target={b.target} pace={b.rangePace} className="mt-3" />}
              <p className="mt-2 text-xs text-fg-muted">
                This week <span className="font-mono font-semibold tabular-nums text-fg">{b.week.total}</span>{hasTarget && <> of {num1(b.weekTarget)}</>}
              </p>
            </div>

            <div className="mt-5 border-t border-border pt-4">
              <div className="flex items-center justify-between gap-2 text-[11px] font-semibold uppercase tracking-wider text-fg-muted">
                <span className="inline-flex items-center gap-1.5"><Zap size={12} className="text-pink" /> Speed to Lead</span>
                <TierChip v={s.pct} />
              </div>
              <div className="mt-2 flex items-baseline gap-2">
                <span className={cn('font-mono text-3xl font-bold tabular-nums', speedText(s.pct))}>{pct(s.pct)}</span>
                <span className="text-xs text-fg-muted">{plural(s.leads, 'lead')}{key === 'team' && TEAM_SPEED_EXCLUDED_NAMES && <> · excl. {TEAM_SPEED_EXCLUDED_NAMES}</>}</span>
              </div>
              <OutcomeBar leads={s.leads} attempted={s.attempted} neverCalled={s.never} connected={s.connected} className="mt-3" />
            </div>

            <div className="mt-5 border-t border-border pt-4">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-fg-muted">
                <span className="inline-flex items-center gap-1.5"><Phone size={12} className="text-pink" /> Calls made</span>
              </div>
              <div className="mt-2 flex items-baseline gap-2">
                <span className="font-mono text-3xl font-bold tabular-nums text-fg">{formatNumber(c.dials)}</span>
                <span className="text-xs text-fg-muted">{c.days ? `${num1(c.perDay)} a day · ${c.connected} connected` : 'none in this range'}</span>
              </div>
            </div>
          </NavLink>
        );
      })}
    </div>
  );
}

// ─── One person: the two parts, each opening its own breakdown ───────────────

function Person({ csr, setters, calls, bookings, monthName, href }: {
  csr: CsrKey; setters: SetterCard[]; calls: CallActivity; bookings: BookingsBoard; monthName: string;
  href: (n: { csr?: CsrKey | null; part?: CsrPart | null }) => string;
}) {
  const accounts = accountsFor(bookings, csr);
  const b = bookingsFor(accounts);
  const s = speedFor(csr, setters);
  const hasTarget = b.withTarget > 0;
  const monthTrack = trackOf(b.bookedTargeted, b.rangePace, hasTarget);
  const weekTrack = trackOf(b.weekBookedTargeted, b.weekPace, hasTarget);
  const late = Math.max(0, s.leads - s.attempted - s.never);
  const myCalls = callsFor(calls, csr);
  const c = callTotals(myCalls);
  const recent = byDay(myCalls).slice(-10);
  const peak = Math.max(1, ...recent.map(d => d.dials));

  return (
    <div className="grid items-stretch gap-6 xl:grid-cols-2">
      <NavLink href={href({ csr, part: 'bookings' })} className="group flex flex-col rounded-2xl border border-border bg-surface p-6 transition-colors hover:border-pink/50">
        <PanelHead icon={CalendarCheck} title="Bookings" sub={`${monthName} · ${plural(accounts.filter(a => !a.cover).length, 'account')}`} />
        <div className="mt-6 grid gap-6 sm:grid-cols-2">
          <div>
            <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-fg-muted">Selected dates <TrackChip t={monthTrack} /></div>
            <div className="mt-2 flex items-baseline gap-1.5">
              <span className="font-mono text-5xl font-bold tabular-nums leading-none text-fg">{b.range.total}</span>
              {hasTarget && <span className="font-mono text-lg tabular-nums text-fg-muted">/ {Math.round(b.target)}</span>}
            </div>
            {hasTarget && <TargetBar booked={b.bookedTargeted} target={b.target} pace={b.rangePace} className="mt-4" />}
            {hasTarget && <p className="mt-2 text-xs text-fg-muted">{signed(b.bookedTargeted - Math.round(b.target))} vs the target for these dates</p>}
          </div>
          <div>
            <div className="flex items-center justify-between text-[11px] font-semibold uppercase tracking-wider text-fg-muted">This week <TrackChip t={weekTrack} /></div>
            <div className="mt-2 flex items-baseline gap-1.5">
              <span className="font-mono text-5xl font-bold tabular-nums leading-none text-fg">{b.week.total}</span>
              {hasTarget && <span className="font-mono text-lg tabular-nums text-fg-muted">/ {num1(b.weekTarget)}</span>}
            </div>
            {hasTarget && <TargetBar booked={b.weekBookedTargeted} target={b.weekTarget} pace={b.weekPace} className="mt-4" />}
            <p className="mt-2 text-xs text-fg-muted">{fmtShort(bookings.weekSince)} – {fmtShort(bookings.until)}</p>
          </div>
        </div>
        <div className="mt-6 border-t border-border pt-4">
          <div className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-fg-muted">LP / manual · selected dates</div>
          <SplitBar c={b.range} />
        </div>
        <BookingsFootnote board={bookings} b={b} />
      </NavLink>

      <NavLink href={href({ csr, part: 'stl' })} className="group flex flex-col rounded-2xl border border-border bg-surface p-6 transition-colors hover:border-pink/50">
        <PanelHead icon={Zap} title="Speed to Lead" sub={`${csr === 'team' ? 'All accounts' : 'Their accounts'} · target ${SPEED_TARGET_PCT}%`} info={DEFINITION} />
        <div className="mt-6 flex items-baseline gap-3">
          <span className={cn('font-mono text-5xl font-bold tabular-nums leading-none', speedText(s.pct))}>{pct(s.pct)}</span>
          <TierChip v={s.pct} />
        </div>
        <OutcomeBar leads={s.leads} attempted={s.attempted} neverCalled={s.never} connected={s.connected} className="mt-5 h-3" />
        <dl className="mt-5 grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-4">
          <Stat label="Leads measured" value={s.leads} />
          <Stat label={`Dialled ≤${SPEED_TO_LEAD_MINUTES}m`} value={s.attempted} dot="bg-green" />
          <Stat label="Dialled late" value={late} dot="bg-yellow" />
          <Stat label="Never phoned" value={s.never} dot="bg-red" />
        </dl>
        <p className="mt-auto border-t border-border pt-3 text-xs text-fg-dim">{[SPEED_WINDOW_TEXT, csr === 'team' ? teamSpeedNote : '', selfBookedNote(s.selfBooked)].filter(Boolean).join(' · ')}</p>
      </NavLink>

      <NavLink href={href({ csr, part: 'calls' })} className="group flex flex-col rounded-2xl border border-border bg-surface p-6 transition-colors hover:border-pink/50 xl:col-span-2">
        <PanelHead icon={Phone} title="Calls made" sub={`${csr === 'team' ? 'Every setter' : 'Every account they dialled'} · per day and per client`} info={CALLS_DEFINITION} />
        <div className="mt-6 grid items-end gap-x-10 gap-y-5 lg:grid-cols-[auto_1fr]">
          <dl className="grid grid-cols-3 gap-x-8">
            <Stat label="Dials" value={c.dials} />
            <Stat label="Connected" value={c.connected} dot="bg-green" />
            <div>
              <dt className="text-[11px] text-fg-muted">A day, on average</dt>
              <dd className="mt-0.5 font-mono text-2xl font-semibold tabular-nums text-fg">{c.days ? num1(c.perDay) : '—'}</dd>
            </div>
          </dl>
          {recent.length > 0 && (
            <div className="flex h-16 min-w-0 items-end gap-1.5" aria-label="Dials per day, latest days">
              {recent.map(d => (
                <Tooltip key={d.day} always label={`${fmtDay(d.day)}: ${plural(d.dials, 'dial')}, ${d.connected} connected`} className="flex h-full min-w-0 flex-1 flex-col items-center justify-end gap-1">
                  <span className="block w-full max-w-8 rounded-t bg-pink/70 transition-colors group-hover:bg-pink" style={{ height: `${Math.max(4, Math.round((d.dials / peak) * 100))}%` }} />
                  <span className="text-[10px] tabular-nums text-fg-dim">{Number(d.day.slice(8))}</span>
                </Tooltip>
              ))}
            </div>
          )}
        </div>
        <p className="mt-5 border-t border-border pt-3 text-xs text-fg-dim">{callsSyncNote(calls.syncedAt)}</p>
      </NavLink>

      {csr !== 'team' && <ScheduleCard card={setters.find(x => x.csr === csr) ?? null} meetingsShown={CALENDAR_SETTERS.includes(csr)} href={href({ csr, part: 'schedule' })} />}
    </div>
  );
}

// The Person page's way into the Schedule: meetings and breaks across the selected dates.
function ScheduleCard({ card, meetingsShown, href }: { card: SetterCard | null; meetingsShown: boolean; href: string }) {
  const days = card?.days ?? [];
  const meetings = days.flatMap(d => d.breaks.filter(b => b.meeting));
  const breaks = days.flatMap(d => d.breaks.filter(b => !b.meeting));
  const mins = meetings.reduce((n, m) => n + toMin(m.end) - toMin(m.start), 0);
  const onShift = days.filter(d => !d.off).length;
  return (
    <NavLink href={href} className="group flex flex-col rounded-2xl border border-border bg-surface p-6 transition-colors hover:border-pink/50 xl:col-span-2">
      <PanelHead icon={CalendarDays} title="Schedule"
        sub={meetingsShown ? 'Shifts, breaks and Google Calendar meetings, week by week, with each lead at the time it arrived' : 'Shifts and breaks, week by week, with each lead at the time it arrived'} cta="Calendar" />
      <dl className="mt-6 grid grid-cols-2 gap-x-8 gap-y-3 sm:grid-cols-4">
        <Stat label="Days on shift" value={onShift} />
        <Stat label="Breaks" value={breaks.length} />
        {meetingsShown && <Stat label="Meetings on shift days" value={meetings.length} dot="bg-secondary" />}
        {meetingsShown && (
          <div>
            <dt className="text-[11px] text-fg-muted">Time in meetings</dt>
            <dd className="mt-0.5 font-mono text-2xl font-semibold tabular-nums text-fg">{mins ? durText(mins) : '—'}</dd>
          </div>
        )}
      </dl>
    </NavLink>
  );
}

// ─── Calls made ──────────────────────────────────────────────────────────────

const CALLS_DEFINITION = `Every outbound dial in the GHL call log, credited to the setter who made it, on whichever account it was (not only calls to new leads). Connected = answered and lasted 60s or more, the same bar as Speed to Lead.`;
const callsSyncNote = (at: string | null) =>
  at ? `Call log last synced ${fmtShort(at.slice(0, 10))} at ${fmtClock(at)}. Calls made since then appear after the next sync.` : 'The call log has not been synced yet.';

const callsFor = (calls: CallActivity, key: CsrKey): CallDay[] => (key === 'team' ? calls.rows : calls.rows.filter(r => r.csr === key));
function callTotals(rows: CallDay[]) {
  const dials = rows.reduce((n, r) => n + r.dials, 0);
  const connected = rows.reduce((n, r) => n + r.connected, 0);
  const days = new Set(rows.map(r => r.day)).size;
  return { dials, connected, days, perDay: days ? dials / days : 0 };
}
function byDay(rows: CallDay[]): { day: string; dials: number; connected: number }[] {
  const m = new Map<string, { day: string; dials: number; connected: number }>();
  for (const r of rows) {
    const d = m.get(r.day) ?? { day: r.day, dials: 0, connected: 0 };
    d.dials += r.dials; d.connected += r.connected;
    m.set(r.day, d);
  }
  return [...m.values()].sort((a, b) => a.day.localeCompare(b.day));
}

// Columns: one per day, or one per week (from Monday) when the range is over a month.
const mondayOf = (day: string): string => {
  const t = Date.parse(`${day}T12:00:00Z`);
  const dow = (new Date(t).getUTCDay() + 6) % 7;
  return new Date(t - dow * 86_400_000).toISOString().slice(0, 10);
};
type Line = { key: string; label: React.ReactNode; cells: Map<string, { dials: number; connected: number }>; dials: number; connected: number; child?: boolean };

function CallsMade({ csr, calls, clients, since, until }: { csr: CsrKey; calls: CallActivity; clients: ClientOption[]; since: string; until: string }) {
  const byId = useMemo(() => new Map(clients.map(c => [c.client_id, c])), [clients]);
  const rows = callsFor(calls, csr);
  const t = callTotals(rows);
  const spanDays = Math.round((Date.parse(until) - Date.parse(since)) / 86_400_000) + 1;
  const weekly = spanDays > 31;
  const col = (day: string) => (weekly ? mondayOf(day) : day);
  const cols = [...new Set(rows.map(r => col(r.day)))].sort();
  const [open, setOpen] = useState<string | null>(null);

  const line = (key: string, label: React.ReactNode, list: CallDay[], child = false): Line => {
    const cells = new Map<string, { dials: number; connected: number }>();
    for (const r of list) {
      const c = cells.get(col(r.day)) ?? { dials: 0, connected: 0 };
      c.dials += r.dials; c.connected += r.connected;
      cells.set(col(r.day), c);
    }
    return { key, label, cells, dials: list.reduce((n, r) => n + r.dials, 0), connected: list.reduce((n, r) => n + r.connected, 0), child };
  };
  const clientLines = (list: CallDay[], prefix: string, child: boolean): Line[] => {
    const ids = [...new Set(list.map(r => r.client_id))];
    return ids.map(id => {
      const c = byId.get(id);
      return line(`${prefix}${id}`, c ? <span className="inline-flex items-center gap-2.5"><Badge c={c} /><span className="truncate">{c.client_name}</span></span> : <span className="text-fg-dim">Other account</span>, list.filter(r => r.client_id === id), child);
    }).sort((a, b) => b.dials - a.dials);
  };

  let lines: Line[];
  if (csr === 'team') {
    const keys = [...new Set(rows.map(r => r.csr))];
    lines = keys
      .map(k => ({ k, l: line(k, <span className="font-semibold">{setterLabel(k)}</span>, rows.filter(r => r.csr === k)) }))
      .sort((a, b) => b.l.dials - a.l.dials)
      .flatMap(({ k, l }) => (open === k ? [l, ...clientLines(rows.filter(r => r.csr === k), `${k}|`, true)] : [l]));
  } else {
    lines = clientLines(rows, '', false);
  }
  const total = line('total', 'Total', rows);
  const colLabel = (c: string) => {
    const [y, m, d] = c.split('-').map(Number);
    const dow = DOW[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
    return weekly ? <><span className="block text-[9px] text-fg-dim">w/c</span>{d} {MONTHS[m - 1]}</> : <><span className="block text-[9px] text-fg-dim">{dow}</span>{d} {MONTHS[m - 1]}</>;
  };
  const cell = (v: { dials: number; connected: number } | undefined, strong = false) =>
    v && v.dials ? (
      <span title={`${plural(v.dials, 'dial')}, ${v.connected} connected`} className={cn('font-mono tabular-nums', strong ? 'font-semibold text-fg' : 'text-fg')}>{v.dials}</span>
    ) : <span className="text-fg-dim">·</span>;

  return (
    <>
      <section aria-label="Calls made summary" className="rounded-2xl border border-border bg-surface p-6">
        <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-fg-muted">Calls made <InfoTip text={CALLS_DEFINITION} /></div>
        <dl className="mt-3 grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-4">
          <Stat label="Dials" value={t.dials} />
          <Stat label="Connected" value={t.connected} dot="bg-green" sub={t.dials ? `${rateOf(t.connected, t.dials)}%` : undefined} />
          <Stat label="Days with calls" value={t.days} />
          <div>
            <dt className="text-[11px] text-fg-muted">A day, on average</dt>
            <dd className="mt-0.5 font-mono text-2xl font-semibold tabular-nums text-fg">{t.days ? num1(t.perDay) : '—'}</dd>
          </div>
        </dl>
        <p className="mt-5 border-t border-border pt-3 text-xs text-fg-dim">{callsSyncNote(calls.syncedAt)}{weekly && ' Over a month is shown by week; pick a shorter range to see each day.'}</p>
      </section>

      <p className="text-sm text-fg-muted">
        {csr === 'team' ? 'Dials per setter. Open a setter to see their accounts.' : 'Dials per account.'} Hover a number to see how many connected.
      </p>

      <div className="overflow-x-auto rounded-2xl border border-border bg-surface">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-border text-[11px] uppercase tracking-wider text-fg-muted">
              <th className="sticky left-0 z-[1] min-w-56 bg-surface px-5 py-3 text-left font-semibold">{csr === 'team' ? 'Setter' : 'Account'}</th>
              {cols.map(c => <th key={c} className="whitespace-nowrap px-2 py-2 text-right text-[10px] font-semibold normal-case">{colLabel(c)}</th>)}
              <th className="px-4 py-3 text-right font-semibold">Total</th>
              <th className="px-4 py-3 text-right font-semibold">Connected</th>
            </tr>
          </thead>
          <tbody>
            {lines.map(l => {
              const toggle = csr === 'team' && !l.child;
              const isOpen = toggle && open === l.key;
              return (
                <tr key={l.key} onClick={toggle ? () => setOpen(isOpen ? null : l.key) : undefined}
                  className={cn('border-b border-border/60', toggle && 'group cursor-pointer hover:bg-surface-2', isOpen && 'bg-surface-2', l.child && 'bg-bg/40 text-[13px]')}>
                  <td className={cn('sticky left-0 z-[1] max-w-72 px-5 py-2.5', l.child ? 'bg-bg pl-10' : isOpen ? 'bg-surface-2' : 'bg-surface group-hover:bg-surface-2')}>
                    <span className="flex items-center justify-between gap-2">
                      {toggle ? <button aria-expanded={isOpen} className="text-left group-hover:text-pink">{l.label}</button> : l.label}
                      {toggle && <ChevronDown size={14} className={cn('shrink-0 text-fg-dim transition-transform duration-200 ease-out', isOpen && 'rotate-180 text-pink')} />}
                    </span>
                  </td>
                  {cols.map(c => <td key={c} className="px-2 py-2.5 text-right">{cell(l.cells.get(c), !l.child && csr === 'team')}</td>)}
                  <td className="px-4 py-2.5 text-right font-mono font-semibold tabular-nums text-fg">{formatNumber(l.dials)}</td>
                  <td className="px-4 py-2.5 text-right font-mono tabular-nums text-fg-muted">{formatNumber(l.connected)}</td>
                </tr>
              );
            })}
            {lines.length === 0 && <tr><td colSpan={cols.length + 3} className="px-5 py-12 text-center text-sm text-fg-dim">No calls in this range.</td></tr>}
          </tbody>
          {lines.length > 0 && (
            <tfoot>
              <tr className="text-[13px]">
                <td className="sticky left-0 z-[1] bg-surface px-5 py-3 font-semibold text-fg">Total</td>
                {cols.map(c => <td key={c} className="px-2 py-3 text-right">{cell(total.cells.get(c), true)}</td>)}
                <td className="px-4 py-3 text-right font-mono font-bold tabular-nums text-fg">{formatNumber(total.dials)}</td>
                <td className="px-4 py-3 text-right font-mono font-semibold tabular-nums text-fg-muted">{formatNumber(total.connected)}</td>
              </tr>
            </tfoot>
          )}
        </table>
      </div>
    </>
  );
}

function PanelHead({ icon: Icon, title, sub, info, cta = 'By account' }: { icon: typeof Zap; title: string; sub: string; info?: string; cta?: string }) {
  return (
    <div className="flex items-start justify-between gap-3">
      <div>
        <h2 className="inline-flex items-center gap-2 text-xl font-bold tracking-tight text-fg"><Icon size={18} className="text-pink" /> {title}{info && <InfoTip text={info} />}</h2>
        <p className="mt-0.5 text-xs text-fg-muted">{sub}</p>
      </div>
      <span className="inline-flex items-center gap-1 text-xs font-medium text-fg-muted transition-colors group-hover:text-pink">{cta} <ChevronRight size={14} className="transition-transform group-hover:translate-x-0.5" /></span>
    </div>
  );
}

function BookingsFootnote({ board, b }: { board: BookingsBoard; b: BookingTotals }) {
  const notes = [
    !board.available ? 'Per-account bookings appear once migration 0020 has run' : '',
    b.accounts > 0 && b.withTarget === 0 ? 'No targets set yet. Add them in Clients' : b.withTarget < b.accounts ? `${b.accounts - b.withTarget} without a target, not in on-track` : '',
    syncNote(board),
  ].filter(Boolean);
  return <p className="mt-auto border-t border-border pt-3 text-xs text-fg-dim">{notes.join(' · ')}</p>;
}

// ─── Bookings by account ─────────────────────────────────────────────────────

function BookingsAccounts({ csr, bookings, clients, monthName }: { csr: CsrKey; bookings: BookingsBoard; clients: ClientOption[]; monthName: string }) {
  const byId = useMemo(() => new Map(clients.map(c => [c.client_id, c])), [clients]);
  const accounts = accountsFor(bookings, csr);
  const b = bookingsFor(accounts);
  // Default: furthest behind target first. Any column header re-sorts; accounts without a
  // target always sit below those with one when sorting by target, +/- or status.
  const [sort, setSort] = useState<{ key: BookSort; asc: boolean }>({ key: 'status', asc: true });
  const rows = sortBookings(accounts, sort);
  const toggle = (key: BookSort) => setSort(s => (s.key === key ? { key, asc: !s.asc } : { key, asc: key === 'name' || key === 'setter' || key === 'status' }));
  const behind = rows.filter(a => trackOf(a.range.total, a.rangePace, a.rangeTarget != null) === 'off').length;

  return (
    <>
      <section aria-label="Bookings summary" className="grid gap-x-10 gap-y-5 rounded-2xl border border-border bg-surface p-6 sm:grid-cols-3">
        <div>
          <div className="text-[11px] font-semibold uppercase tracking-wider text-fg-muted">{monthName}</div>
          <div className="mt-1 flex items-baseline gap-1.5">
            <span className="font-mono text-4xl font-bold tabular-nums text-fg">{b.range.total}</span>
            {b.withTarget > 0 && <span className="font-mono text-base tabular-nums text-fg-muted">/ {Math.round(b.target)}</span>}
          </div>
          {b.withTarget > 0 && <p className="mt-1 text-xs text-fg-muted">{signed(b.bookedTargeted - Math.round(b.target))} vs target · {behind === 0 ? <span className="text-green">all on track</span> : <><span className="font-semibold text-red">{behind}</span> off track</>}</p>}
        </div>
        <div>
          <div className="text-[11px] font-semibold uppercase tracking-wider text-fg-muted">This week · {fmtShort(bookings.weekSince)} – {fmtShort(bookings.until)}</div>
          <div className="mt-1 flex items-baseline gap-1.5">
            <span className="font-mono text-4xl font-bold tabular-nums text-fg">{b.week.total}</span>
            {b.withTarget > 0 && <span className="font-mono text-base tabular-nums text-fg-muted">/ {num1(b.weekTarget)}</span>}
          </div>
        </div>
        <div>
          <div className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-fg-muted">LP / manual</div>
          <SplitBar c={b.range} />
        </div>
      </section>

      <div className="overflow-x-auto rounded-2xl border border-border bg-surface">
        <table className="w-full min-w-[760px] text-sm">
          <thead>
            <tr className="border-b border-border text-[11px] uppercase tracking-wider text-fg-muted">
              <SortHead label="Account" k="name" sort={sort} onSort={toggle} className="px-5 text-left" />
              {csr === 'team' && <SortHead label="Setter" k="setter" sort={sort} onSort={toggle} className="px-3 text-left" />}
              <SortHead label="Target" k="target" sort={sort} onSort={toggle} className="px-3 text-right" info="The monthly target's share of the selected dates. Hover a figure for the monthly target." />
              <SortHead label="Booked" k="booked" sort={sort} onSort={toggle} className="px-3 text-right" />
              <SortHead label="LP / MAN" k="lp" sort={sort} onSort={toggle} className="w-[18%] px-3 text-left" info="LP = booked on the landing page. MAN = booked by a setter. Sorts by LP share. From the Appointment Setting Tracker; months before October 2026 logged SMS / CALL instead, so they have no split." />
              <SortHead label="This week" k="week" sort={sort} onSort={toggle} className="px-3 text-right" />
              <SortHead label="+/-" k="diff" sort={sort} onSort={toggle} className="px-3 text-right" info="Bookings in the selected dates minus the target for those dates." />
              <SortHead label="Status" k="status" sort={sort} onSort={toggle} className="px-5 text-right" info="On track = bookings are at or above the target pro rata up to today. Sorted furthest behind first." />
            </tr>
          </thead>
          <tbody>
            {rows.map(a => {
              const c = byId.get(a.client_id);
              const track = trackOf(a.range.total, a.rangePace, a.rangeTarget != null);
              const goal = a.rangeTarget == null ? null : Math.round(a.rangeTarget);
              return (
                <tr key={a.client_id} className={cn('border-b border-border/60 last:border-0', a.range.total === 0 && a.rangeTarget == null && 'text-fg-dim')}>
                  <td className="px-5 py-3"><span className="inline-flex items-center gap-3">{c && <Badge c={c} />}<span className="font-medium text-fg">{a.client_name}</span>{a.cover && <span className="rounded bg-border px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-fg-muted">cover</span>}</span></td>
                  {csr === 'team' && <td className="px-3 py-3 text-fg-muted">{setterLabel(a.csr)}</td>}
                  <td className="px-3 py-3 text-right font-mono tabular-nums text-fg-muted">
                    {goal == null ? '—' : <Tooltip always label={`${a.target} a month`} className="inline-block">{goal}</Tooltip>}
                  </td>
                  <td className="px-3 py-3 text-right font-mono text-base font-semibold tabular-nums text-fg">{a.range.total}</td>
                  <td className="px-3 py-3"><SplitBar c={a.range} /></td>
                  <td className="px-3 py-3 text-right font-mono tabular-nums">{a.week.total}{a.weekTarget != null && <span className="text-fg-dim"> / {num1(a.weekTarget)}</span>}</td>
                  <td className={cn('px-3 py-3 text-right font-mono text-base font-semibold tabular-nums', goal == null ? 'text-fg-dim' : a.range.total >= goal ? 'text-green' : track === 'on' ? 'text-fg' : 'text-red')}>
                    {goal == null ? '—' : signed(a.range.total - goal)}
                  </td>
                  <td className="px-5 py-3 text-right"><TrackChip t={track} /></td>
                </tr>
              );
            })}
            {rows.length === 0 && <tr><td colSpan={8} className="px-5 py-12 text-center text-sm text-fg-dim">No accounts assigned.</td></tr>}
          </tbody>
        </table>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3">
      <p className="text-xs text-fg-dim">
        {[
          !bookings.available ? 'Per-account bookings appear once migration 0020 has run' : '',
          b.withTarget < b.accounts ? 'Set monthly targets on each client in Clients' : '',
          csr === 'team' && bookings.unmatched.length ? `Sheet columns with no matching client: ${bookings.unmatched.map(u => `${u.account} (${u.total})`).join(', ')}` : '',
          csr !== 'team' ? `From ${personLabel(csr)}’s own tab in the tracker sheet; accounts marked cover aren’t theirs and have no target` : '',
          syncNote(bookings),
        ].filter(Boolean).join(' · ')}
      </p>
      <SheetSyncButton />
      </div>
    </>
  );
}

// ─── Sorting the bookings table ──────────────────────────────────────────────

type BookSort = 'name' | 'setter' | 'target' | 'booked' | 'lp' | 'week' | 'diff' | 'status';

function sortBookings(list: AccountBookings[], sort: { key: BookSort; asc: boolean }): AccountBookings[] {
  const dir = sort.asc ? 1 : -1;
  const name = (a: AccountBookings, b: AccountBookings) => a.client_name.localeCompare(b.client_name);
  const lpShare = (a: AccountBookings) => (a.range.split ? a.range.lp / a.range.split : -1);
  const diff = (a: AccountBookings) => a.range.total - Math.round(a.rangeTarget ?? 0);
  const behind = (a: AccountBookings) => a.range.total - (a.rangePace ?? 0);
  const needsTarget = sort.key === 'target' || sort.key === 'diff' || sort.key === 'status';
  return [...list].sort((a, b) => {
    if (needsTarget) {
      const na = a.rangeTarget == null, nb = b.rangeTarget == null;
      if (na !== nb) return Number(na) - Number(nb);
      if (na && nb) return b.range.total - a.range.total || name(a, b);
    }
    const d =
      sort.key === 'name' ? name(a, b)
      : sort.key === 'setter' ? setterLabel(a.csr).localeCompare(setterLabel(b.csr))
      : sort.key === 'target' ? (a.rangeTarget ?? 0) - (b.rangeTarget ?? 0)
      : sort.key === 'booked' ? a.range.total - b.range.total
      : sort.key === 'lp' ? lpShare(a) - lpShare(b)
      : sort.key === 'week' ? a.week.total - b.week.total
      : sort.key === 'diff' ? diff(a) - diff(b)
      : behind(a) - behind(b);
    return dir * d || name(a, b);
  });
}

function SortHead({ label, k, sort, onSort, className, info }: { label: string; k: BookSort; sort: { key: BookSort; asc: boolean }; onSort: (k: BookSort) => void; className?: string; info?: string }) {
  const active = sort.key === k;
  const Arrow = sort.asc ? ChevronUp : ChevronDown;
  return (
    <th aria-sort={active ? (sort.asc ? 'ascending' : 'descending') : 'none'} className={cn('py-3 font-semibold', className)}>
      <span className="inline-flex items-center gap-1">
        <button onClick={() => onSort(k)} className={cn('inline-flex items-center gap-1 uppercase tracking-wider transition-colors hover:text-fg', active && 'text-fg')}>
          {label} <Arrow size={12} className={cn(!active && 'opacity-0')} />
        </button>
        {info && <InfoTip text={info} />}
      </span>
    </th>
  );
}

// Pull the tracker sheet now, instead of waiting for the background refresh.
function SheetSyncButton() {
  const router = useRouter();
  const [pending, start] = useTransition();
  const run = () => start(async () => {
    const res = await syncSheetAction();
    if (res.ok) { toast.success('Tracker sheet synced'); router.refresh(); }
    else toast.error('Sheet sync failed', { description: res.error });
  });
  return (
    <button onClick={run} disabled={pending}
      className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface px-3 py-2 text-xs font-medium text-fg-muted transition-colors hover:border-border-strong hover:text-fg disabled:opacity-50">
      {pending ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />} Sync sheet
    </button>
  );
}

// ─── Speed to Lead by account, each opening to its leads ─────────────────────

type SpeedRow = { client_id: string; csr: string | null; cover: boolean; leads: number; attempted: number; connected: number; neverCalled: number; pct: number | null };

function SpeedAccounts({ csr, overview, setters, leads, clients, detailHref }: {
  csr: CsrKey; overview: CallOverviewRow[]; setters: SetterCard[]; leads: LeadEval[]; clients: ClientOption[]; detailHref: (id: string) => string;
}) {
  const byId = useMemo(() => new Map(clients.map(c => [c.client_id, c])), [clients]);
  const card = csr === 'team' ? null : setters.find(s => s.csr === csr) ?? null;
  const s = speedFor(csr, setters);
  const [open, setOpen] = useState<string | null>(null);

  const rows: SpeedRow[] = csr === 'team'
    ? overview.map(r => ({ client_id: r.client.client_id, csr: r.row.csr, cover: false, leads: r.row.leads, attempted: r.row.attempted, connected: r.row.connected, neverCalled: r.row.neverCalled, pct: r.row.pct }))
    : (card?.clients ?? []).map(c => ({ ...c, csr }));
  // Worst first; accounts with no leads at the bottom.
  rows.sort((a, b) => Number(a.leads === 0) - Number(b.leads === 0) || (a.pct ?? 0) - (b.pct ?? 0) || b.leads - a.leads);

  const leadsFor = (r: SpeedRow) => leads.filter(l => l.client_id === r.client_id && (csr === 'team' || l.responsible === csr));
  const late = Math.max(0, s.leads - s.attempted - s.never);
  const below = rows.filter(r => r.leads > 0 && !onTarget(r.pct)).length;

  return (
    <>
      <section aria-label="Speed to Lead summary" className="rounded-2xl border border-border bg-surface p-6">
        <div className="grid items-center gap-x-10 gap-y-5 lg:grid-cols-[auto_1fr]">
          <div>
            <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-fg-muted">Speed to Lead <InfoTip text={DEFINITION} /></div>
            <div className="mt-1 flex items-baseline gap-3">
              <span className={cn('font-mono text-5xl font-bold tabular-nums leading-none', speedText(s.pct))}>{pct(s.pct)}</span>
              <TierChip v={s.pct} />
            </div>
          </div>
          <div className="min-w-0">
            <OutcomeBar leads={s.leads} attempted={s.attempted} neverCalled={s.never} connected={s.connected} className="h-3" />
            <dl className="mt-4 grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-4">
              <Stat label="Leads measured" value={s.leads} />
              <Stat label={`Dialled ≤${SPEED_TO_LEAD_MINUTES}m`} value={s.attempted} dot="bg-green" sub={s.connected ? `${s.connected} connected` : undefined} />
              <Stat label="Dialled late" value={late} dot="bg-yellow" />
              <Stat label="Never phoned" value={s.never} dot="bg-red" />
            </dl>
          </div>
        </div>
        <p className="mt-5 border-t border-border pt-3 text-xs text-fg-dim">{[SPEED_WINDOW_TEXT, csr === 'team' ? teamSpeedNote : '', card?.medianMinutes != null ? `Median ${card.medianMinutes}m to first dial` : '', selfBookedNote(s.selfBooked)].filter(Boolean).join(' · ')}</p>
      </section>

      {card && card.days.length > 0 && (
        <div className="flex items-center gap-4 rounded-2xl border border-border bg-surface px-6 py-3">
          <span className="shrink-0 text-[11px] font-semibold uppercase tracking-wider text-fg-muted">Shifts</span>
          <div className="flex min-w-0 gap-1 overflow-x-auto py-1">
            {card.days.map(d => <ShiftCell key={d.date} r={d} />)}
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-fg-muted">
          {rows.every(r => r.leads === 0) ? 'No measured leads in this range.'
            : below === 0 ? <span className="text-green">Every account on target</span>
            : <><span className="font-semibold text-red">{below}</span> {below === 1 ? 'account' : 'accounts'} below target. Open one to see its leads.</>}
        </p>
        <BarLegend />
      </div>

      <div className="overflow-x-auto rounded-2xl border border-border bg-surface">
        <table className="w-full min-w-[680px] text-sm">
          <thead>
            <tr className="border-b border-border text-[11px] uppercase tracking-wider text-fg-muted">
              <th className="px-5 py-3 text-left font-semibold">Account</th>
              {csr === 'team' && <th className="px-3 py-3 text-left font-semibold">Setter</th>}
              <th className="px-3 py-3 text-right font-semibold">Leads</th>
              <th className="w-[36%] px-3 py-3 text-left font-semibold">Outcome</th>
              <th className="px-3 py-3 text-right font-semibold">Speed to Lead</th>
              <th className="w-10" />
            </tr>
          </thead>
          <tbody>
            {rows.map(r => {
              const client = byId.get(r.client_id);
              if (!client) return null;
              const isOpen = open === r.client_id;
              const list = isOpen ? leadsFor(r) : [];
              return (
                <Fragment key={r.client_id}>
                  <tr onClick={() => setOpen(isOpen ? null : r.client_id)} className={cn('group cursor-pointer border-b border-border/60 transition-colors hover:bg-surface-2', isOpen && 'bg-surface-2', r.leads === 0 && 'text-fg-dim')}>
                    <td className="px-5 py-3">
                      <span className="inline-flex items-center gap-3">
                        <Badge c={client} />
                        <button aria-expanded={isOpen} onClick={e => { e.stopPropagation(); setOpen(isOpen ? null : r.client_id); }}
                          className={cn('rounded text-left font-medium group-hover:text-pink', r.leads === 0 ? 'text-fg-muted' : 'text-fg')}>{client.client_name}</button>
                        {r.cover && <span className="rounded bg-border px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-fg-muted">cover</span>}
                      </span>
                    </td>
                    {csr === 'team' && <td className="px-3 py-3 text-fg-muted">{setterLabel(r.csr)}</td>}
                    <td className="px-3 py-3 text-right font-mono tabular-nums">{r.leads}</td>
                    <td className="px-3 py-3">{r.leads > 0 ? <OutcomeBar leads={r.leads} attempted={r.attempted} neverCalled={r.neverCalled} connected={r.connected} /> : <span className="text-xs">No leads measured</span>}</td>
                    <td className={cn('px-3 py-3 text-right font-mono text-base font-semibold tabular-nums', speedText(r.pct))}>{pct(r.pct)}</td>
                    <td className="pr-4 text-right"><ChevronDown size={15} className={cn('inline text-fg-dim transition-transform duration-200 ease-out group-hover:text-pink', isOpen && 'rotate-180 text-pink')} /></td>
                  </tr>
                  {isOpen && (
                    <tr className="border-b border-border/60 bg-bg/40">
                      <td colSpan={csr === 'team' ? 6 : 5} className="px-5 py-4">
                        <LeadList leads={list} />
                        <NavLink href={detailHref(r.client_id)} className="mt-3 inline-flex items-center gap-1 text-xs font-medium text-fg-muted transition-colors hover:text-pink">
                          Account detail and call sync <ChevronRight size={13} />
                        </NavLink>
                      </td>
                    </tr>
                  )}
                </Fragment>
              );
            })}
            {rows.length === 0 && <tr><td colSpan={6} className="px-5 py-12 text-center text-sm text-fg-dim">No measured accounts in this range.</td></tr>}
          </tbody>
        </table>
      </div>
    </>
  );
}

// The leads behind one account's rate, each name opening the contact in GHL.
function LeadList({ leads }: { leads: LeadEval[] }) {
  if (leads.length === 0) return <p className="py-2 text-xs text-fg-dim">No leads measured for this account in this range.</p>;
  return (
    <table className="pop w-full text-sm">
      <thead>
        <tr className="border-b border-border text-[10px] uppercase tracking-wider text-fg-muted">
          <th className="px-2 py-2 text-left font-semibold">Lead</th>
          <th className="px-2 py-2 text-left font-semibold">Arrived</th>
          <th className="px-2 py-2 text-right font-semibold">First dial</th>
          <th className="px-2 py-2 text-left font-semibold">By</th>
          <th className="px-2 py-2 text-right font-semibold">Outcome</th>
        </tr>
      </thead>
      <tbody>
        {leads.map(l => (
          <tr key={l.source_id} className={cn('border-b border-border/40 last:border-0', l.selfBooked && 'opacity-60')}>
            <td className="px-2 py-2">
              <a href={ghlContact(l.client_id, l.source_id)} target="_blank" rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 rounded font-medium text-fg transition-colors hover:text-pink">
                {l.name} <ExternalLink size={12} className="text-fg-dim" />
              </a>
            </td>
            <td className="whitespace-nowrap px-2 py-2 font-mono text-xs tabular-nums text-fg-muted">{fmtDay(l.day)} · {fmtClock(l.arrivedAt)}</td>
            <td className={cn('whitespace-nowrap px-2 py-2 text-right font-mono text-xs tabular-nums', l.minsToDial == null ? 'text-red' : l.attempted ? 'text-green' : 'text-yellow')}>
              {l.minsToDial == null ? 'never' : l.minsToDial < 60 ? `${l.minsToDial}m` : l.minsToDial < 1440 ? `${Math.round(l.minsToDial / 60)}h` : `${Math.round(l.minsToDial / 1440)}d`}
            </td>
            <td className="px-2 py-2 text-xs text-fg-muted">{l.firstDialBy ?? '—'}</td>
            <td className="px-2 py-2 text-right"><OutcomeChip l={l} /></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function OutcomeChip({ l }: { l: LeadEval }) {
  return l.selfBooked ? <Tooltip always label={`Paid a deposit ${l.paidAt ? fmtDay(l.paidAt.slice(0, 10)) + ' ' + fmtClock(l.paidAt) : ''} within 30 min, before any call — not counted`} className="inline-block"><span className="rounded-md bg-pink/15 px-2 py-0.5 text-[10px] font-semibold text-pink">Self-booked</span></Tooltip>
    : l.connected ? <span className="rounded-md bg-green/15 px-2 py-0.5 text-[10px] font-semibold text-green">Connected</span>
    : l.attempted ? <span className="rounded-md bg-surface-2 px-2 py-0.5 text-[10px] font-semibold text-fg-muted">Dialled, no answer</span>
    : l.minsToDial != null ? <span className="rounded-md bg-yellow/15 px-2 py-0.5 text-[10px] font-semibold text-yellow">Late</span>
    : <span className="rounded-md bg-red/15 px-2 py-0.5 text-[10px] font-semibold text-red">Missed</span>;
}

// ─── Shared pieces ───────────────────────────────────────────────────────────

// ─── Outcome bar: one shape per row instead of five numbers ──────────────────
// Segments, left to right: dialled ≤30m (green) · dialled late (amber) · never phoned
// (red). Width = share of that row's leads. Exact counts live in the hover tooltip.
function OutcomeBar({ leads, attempted, neverCalled, connected, className }: { leads: number; attempted: number; neverCalled: number; connected?: number; className?: string }) {
  const late = Math.max(0, leads - attempted - neverCalled);
  const seg = [
    { n: attempted, cls: 'bg-green', label: `dialled ≤${SPEED_TO_LEAD_MINUTES}m`, extra: connected != null ? ` (${connected} connected)` : '' },
    { n: late, cls: 'bg-yellow', label: 'dialled late', extra: '' },
    { n: neverCalled, cls: 'bg-red', label: 'never phoned', extra: '' },
  ];
  const share = (n: number) => (leads ? Math.round((1000 * n) / leads) / 10 : 0);
  return (
    <div className={cn('flex h-2.5 w-full gap-0.5 overflow-visible rounded-full bg-surface-2', className)}>
      {leads > 0 && seg.filter(x => x.n > 0).map(x => (
        // Each segment explains itself on hover — one tooltip per colour, not one for the bar.
        <Tooltip key={x.label} always label={`${x.n} of ${leads} ${x.label} · ${share(x.n)}%${x.extra}`} className="h-full cursor-default" style={{ width: `${(x.n / leads) * 100}%` }}>
          <div className={cn('h-full w-full rounded-full transition-opacity hover:opacity-80', x.cls)} />
        </Tooltip>
      ))}
    </div>
  );
}

function BarLegend() {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-fg-muted">
      <span className="inline-flex items-center gap-1"><span className="h-2 w-2 rounded-sm bg-green" /> Dialled ≤{SPEED_TO_LEAD_MINUTES}m</span>
      <span className="inline-flex items-center gap-1"><span className="h-2 w-2 rounded-sm bg-yellow" /> Dialled late</span>
      <span className="inline-flex items-center gap-1"><span className="h-2 w-2 rounded-sm bg-red" /> Never phoned</span>
    </div>
  );
}

// ─── Summary: the one headline for whatever is on screen ─────────────────────
// The rate, the bar that explains it, and the four counts the bar is made of.

function Summary({ leads, attempted, connected, never, rate, note }: { leads: number; attempted: number; connected: number; never: number; rate: number | null; note?: string }) {
  const late = Math.max(0, leads - attempted - never);
  return (
    <section aria-label="Speed to Lead summary" className="rounded-2xl border border-border bg-surface p-6">
      <div className="grid items-center gap-x-10 gap-y-5 lg:grid-cols-[auto_1fr]">
        <div>
          <div className="inline-flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-fg-muted">Speed to Lead <InfoTip text={DEFINITION} /></div>
          <div className="mt-1 flex items-baseline gap-3">
            <span className={cn('font-mono text-5xl font-bold tabular-nums leading-none', speedText(rate))}>{pct(rate)}</span>
            <TierChip v={rate} />
          </div>
        </div>
        <div className="min-w-0">
          <OutcomeBar leads={leads} attempted={attempted} neverCalled={never} connected={connected} className="h-3" />
          <dl className="mt-4 grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-4">
            <Stat label="Leads on shift" value={leads} />
            <Stat label={`Dialled ≤${SPEED_TO_LEAD_MINUTES}m`} value={attempted} dot="bg-green" sub={connected ? `${connected} connected` : undefined} />
            <Stat label="Dialled late" value={late} dot="bg-yellow" />
            <Stat label="Never phoned" value={never} dot="bg-red" />
          </dl>
        </div>
      </div>
      {note && <p className="mt-5 border-t border-border pt-3 text-xs text-fg-dim">{note}</p>}
    </section>
  );
}

function Stat({ label, value, dot, sub }: { label: string; value: number; dot?: string; sub?: string }) {
  return (
    <div>
      <dt className="flex items-center gap-1.5 text-[11px] text-fg-muted">{dot && <span className={cn('h-2 w-2 rounded-sm', dot)} />}{label}</dt>
      <dd className="mt-0.5 font-mono text-2xl font-semibold tabular-nums text-fg">
        {formatNumber(value)}{sub && <span className="ml-2 font-sans text-[11px] font-normal text-fg-dim">{sub}</span>}
      </dd>
    </div>
  );
}

// One day of a setter's shift history: colour is that day's rate, the number is its leads.
function ShiftCell({ r }: { r: ShiftRow }) {
  const day = Number(r.date.slice(8, 10));
  const label = r.off
    ? `${fmtDay(r.date)} · off`
    : `${fmtDay(r.date)} · ${r.start}–${r.end}${r.breaks.map(b => ` · ${b.meeting ? 'meeting' : 'break'} ${b.start}–${b.end}`).join('')} · ${r.leads === 0 ? 'no leads' : `${r.attempted} of ${r.leads} dialled ≤${SPEED_TO_LEAD_MINUTES}m (${r.pct}%)`}${r.coverLeads ? ` · ${r.coverLeads} cover` : ''}`;
  const cls = r.off ? 'bg-border text-fg-dim'
    : r.leads === 0 ? 'border border-border bg-surface-2 text-fg-dim'
    : onTarget(r.pct) ? 'bg-green text-black'
    : 'bg-red text-white';
  return (
    <Tooltip label={label} always className="shrink-0">
      <div className="flex w-8 flex-col items-center gap-1">
        <div className={cn('flex h-7 w-8 items-center justify-center rounded-md font-mono text-[10px] font-semibold tabular-nums', cls)}>
          {r.off ? <Moon size={11} /> : r.leads > 0 ? r.leads : ''}
        </div>
        <span className="text-[9px] tabular-nums text-fg-dim">{day}</span>
      </div>
    </Tooltip>
  );
}

// ─── Detail: one client — headline, who dialled, and the lead-by-lead log ────

function Detail({ row }: { row: CallDetail }) {
  const { client, speed: s } = row;
  const [pending, start] = useTransition();
  const sync = () => {
    start(async () => {
      const res = await syncClientCallsAction(client.client_id, 30);
      if (res.ok) toast.success('Calls synced', { description: `${res.calls ?? 0} calls from ${res.conversationsScanned ?? 0} conversations.` });
      else toast.error('Call sync failed', { description: res.error });
    });
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-col gap-4 rounded-2xl border border-border bg-surface p-6 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-3.5">
          <Badge c={client} big />
          <div>
            <h2 className="text-2xl font-bold tracking-tight text-fg">{client.client_name}</h2>
            <p className="text-xs text-fg-muted">Assigned setter · <span className="text-fg">{setterLabel(s.assigned)}</span>{s.assigned && !isTrackedSetter(s.assigned) && <span className="ml-1.5 rounded bg-border px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-fg-dim">Speed to Lead not tracked</span>}</p>
          </div>
        </div>
        <button onClick={sync} disabled={pending}
          className="inline-flex items-center gap-1.5 self-start rounded-lg border border-border bg-surface px-3 py-2 text-xs font-medium text-fg-muted transition-colors hover:border-border-strong hover:text-fg disabled:opacity-50">
          {pending ? <Loader2 size={13} className="animate-spin" /> : <RefreshCw size={13} />} Sync calls
        </button>
      </div>

      {s.callsOnFile === 0 && (
        <div className="rounded-xl border border-yellow/30 bg-yellow/10 px-4 py-2.5 text-xs text-yellow">
          No calls on file for this client yet — every lead below shows as never phoned. Hit <span className="font-semibold">Sync calls</span> to pull recent activity from GHL.
        </div>
      )}

      <Summary leads={s.leadsInHours} attempted={s.contactedWithin} connected={s.connectedWithin} never={s.neverCalled} rate={s.pct}
        note={[s.medianMinutes != null ? `Median ${s.medianMinutes}m to first dial` : 'No dials yet', selfBookedNote(s.selfBooked)].filter(Boolean).join(' · ')} />

      {s.perCsr.length > 0 && (
        <div className="rounded-2xl border border-border bg-surface p-5">
          <div className="mb-3 inline-flex items-center gap-2 text-sm font-semibold text-fg"><Users size={14} className="text-pink" /> Who dialled first</div>
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-border text-[10px] uppercase tracking-wider text-fg-muted">
                <th className="px-2 py-2 text-left font-semibold">Setter</th>
                <th className="px-2 py-2 text-right font-semibold">Leads phoned</th>
                <th className="px-2 py-2 text-right font-semibold">≤{SPEED_TO_LEAD_MINUTES}m</th>
                <th className="px-2 py-2 text-right font-semibold"><span className="inline-flex items-center gap-1">Of their dials <InfoTip text="Of the leads this person was first to phone, the share dialled within 30 min. The client's scored rate above also counts never-phoned leads as misses." /></span></th>
              </tr>
            </thead>
            <tbody>
              {s.perCsr.map(r => (
                <tr key={r.csr} className="border-b border-border/50">
                  <td className="px-2 py-2.5 font-medium text-fg">{r.csr}</td>
                  <td className="px-2 py-2.5 text-right font-mono tabular-nums">{r.called}</td>
                  <td className="px-2 py-2.5 text-right font-mono tabular-nums text-green">{r.within}</td>
                  <td className={cn('px-2 py-2.5 text-right font-mono tabular-nums', speedText(r.pct))}>{pct(r.pct)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <LeadLog leads={s.leads} />
    </div>
  );
}

function LeadLog({ leads }: { leads: LeadEval[] }) {
  const [showAll, setShowAll] = useState(false);
  const list = showAll ? leads : leads.slice(0, 40);
  const measured = leads.filter(l => !l.selfBooked).length;
  return (
    <div className="rounded-2xl border border-border bg-surface p-5">
      <div className="mb-3 flex items-center justify-between">
        <div className="inline-flex items-center gap-2 text-sm font-semibold text-fg"><PhoneOutgoing size={14} className="text-pink" /> Lead log <span className="text-xs font-normal text-fg-dim">· {measured} measured lead{measured === 1 ? '' : 's'}{leads.length > measured ? ` + ${leads.length - measured} self-booked` : ''}, newest first</span></div>
      </div>
      {leads.length === 0 ? (
        <div className="py-8 text-center text-xs text-fg-dim">No measured leads in this range.</div>
      ) : (
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-border text-[10px] uppercase tracking-wider text-fg-muted">
              <th className="px-2 py-2 text-left font-semibold">Arrived</th>
              <th className="px-2 py-2 text-left font-semibold">Lead</th>
              <th className="px-2 py-2 text-left font-semibold"><span className="inline-flex items-center gap-1">Responsible <InfoTip text="The setter the account is assigned to." /></span></th>
              <th className="px-2 py-2 text-right font-semibold">First dial</th>
              <th className="px-2 py-2 text-left font-semibold">By</th>
              <th className="px-2 py-2 text-right font-semibold">Outcome</th>
            </tr>
          </thead>
          <tbody>
            {list.map(l => (
              <tr key={l.source_id} className={cn('border-b border-border/40', l.selfBooked && 'opacity-60')}>
                <td className="whitespace-nowrap px-2 py-2 font-mono text-xs tabular-nums text-fg-muted">{fmtDay(l.day)} · {fmtClock(l.arrivedAt)}</td>
                <td className="px-2 py-2"><a href={ghlContact(l.client_id, l.source_id)} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1.5 rounded text-fg transition-colors hover:text-pink">{l.name} <ExternalLink size={12} className="text-fg-dim" /></a></td>
                <td className="px-2 py-2 text-fg-muted">{setterLabel(l.responsible)}{l.cover && <span className="ml-1 rounded bg-border px-1 py-0.5 text-[9px] font-semibold uppercase tracking-wide text-fg-dim">cover</span>}</td>
                <td className={cn('whitespace-nowrap px-2 py-2 text-right font-mono text-xs tabular-nums', l.minsToDial == null ? 'text-red' : l.attempted ? 'text-green' : 'text-yellow')}>
                  {l.minsToDial == null ? 'never' : l.minsToDial < 60 ? `${l.minsToDial}m` : l.minsToDial < 1440 ? `${Math.round(l.minsToDial / 60)}h` : `${Math.round(l.minsToDial / 1440)}d`}
                </td>
                <td className="px-2 py-2 text-xs text-fg-muted">{l.firstDialBy ?? '—'}</td>
                <td className="px-2 py-2 text-right">
                  <OutcomeChip l={l} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {leads.length > 40 && !showAll && (
        <button onClick={() => setShowAll(true)} className="mt-3 text-xs font-medium text-fg-muted hover:text-pink">Show all {leads.length} leads</button>
      )}
    </div>
  );
}

// ─── Shared bits ─────────────────────────────────────────────────────────────

function Badge({ c, big = false }: { c: ClientOption; big?: boolean }) {
  const cls = big ? 'h-12 w-12 rounded-2xl' : 'h-8 w-8 rounded-lg';
  return c.logo_url ? (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={c.logo_url} alt="" className={cn(cls, 'shrink-0 border border-border object-cover')} />
  ) : (
    <div className={cn(cls, 'flex shrink-0 items-center justify-center text-[10px] font-bold text-fg-muted')} style={{ background: clientColor(c.client_id) }}>
      {clientInitials(c.client_name)}
    </div>
  );
}

// ─── Schedule: a week calendar of shift, breaks, calendar meetings and leads ──

const toMin = (hhmm: string) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };
const durText = (mins: number) => (mins < 60 ? `${mins}m` : `${Math.floor(mins / 60)}h${mins % 60 ? ` ${mins % 60}m` : ''}`);
const HOUR_PX = 52;
const londonToday = () => {
  const p = new Date().toLocaleDateString('en-GB', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).split('/');
  return `${p[2]}-${p[1]}-${p[0]}`;
};

const LEAD_STYLE: Record<ScheduleLead['outcome'], { dot: string; label: string }> = {
  dialled: { dot: 'bg-green border-green', label: `dialled ≤${SPEED_TO_LEAD_MINUTES}m` },
  late: { dot: 'bg-yellow border-yellow', label: 'dialled late' },
  never: { dot: 'bg-red border-red', label: 'never phoned' },
  selfBooked: { dot: 'bg-fg-dim border-fg-dim', label: 'paid before a call, not counted' },
  meeting: { dot: 'bg-surface border-secondary', label: 'in a meeting, not measured' },
  break: { dot: 'bg-surface border-fg-muted', label: 'on a break, not measured' },
};

function Schedule({ schedule, clients }: { schedule: SetterSchedule; clients: ClientOption[] }) {
  const byId = useMemo(() => new Map(clients.map(c => [c.client_id, c])), [clients]);
  const today = londonToday();
  // Meetings only for setters whose Google Calendar is read; everyone else sees shifts and breaks.
  const showMeetings = CALENDAR_SETTERS.includes(schedule.csr);
  // The 'now' line is drawn after mount only, so the server and browser render the same page.
  const [now, setNow] = useState<string | null>(null);
  useEffect(() => {
    const tick = () => setNow(new Date().toISOString());
    tick();
    const t = setInterval(tick, 60_000);
    return () => clearInterval(t);
  }, []);

  // Mondays of every week the range touches; open on the week holding today (or the last one).
  const weeks = useMemo(() => [...new Set(schedule.days.map(d => mondayOf(d.date)))], [schedule.days]);
  const [wi, setWi] = useState(() => { const i = weeks.indexOf(mondayOf(today)); return i >= 0 ? i : weeks.length - 1; });
  const week = weeks[Math.min(Math.max(wi, 0), weeks.length - 1)];

  const allMeetings = schedule.days.flatMap(d => d.meetings.map(m => ({ date: d.date, ...m, mins: toMin(m.end) - toMin(m.start) })));
  const meetingMins = allMeetings.reduce((n, m) => n + m.mins, 0);
  const inMeeting = schedule.leads.filter(l => l.outcome === 'meeting');
  const onBreak = schedule.leads.filter(l => l.outcome === 'break');

  if (!week) return <p className="text-sm text-fg-dim">No days in this range.</p>;

  // The week's days: Mon–Fri, plus a weekend day only if something happened on it.
  const dayMap = new Map(schedule.days.map(d => [d.date, d]));
  const leadsByDay = new Map<string, ScheduleLead[]>();
  for (const l of schedule.leads) leadsByDay.set(l.day, [...(leadsByDay.get(l.day) ?? []), l]);
  const cols: string[] = [];
  for (let i = 0; i < 7; i++) {
    const d = new Date(Date.parse(`${week}T12:00:00Z`) + i * 86_400_000).toISOString().slice(0, 10);
    const sd = dayMap.get(d);
    const busy = !!(sd?.shift || (showMeetings && sd?.meetings.length) || leadsByDay.get(d)?.length);
    if (i < 5 || busy) cols.push(d);
  }

  // Hours shown: 08:00–19:00, widened to fit anything earlier or later that week.
  const marks = cols.flatMap(d => {
    const sd = dayMap.get(d);
    return [
      ...(sd?.shift ? [toMin(sd.shift.start), toMin(sd.shift.end)] : []),
      ...(showMeetings ? sd?.meetings ?? [] : []).flatMap(m => [toMin(m.start), toMin(m.end)]),
      ...(sd?.breaks ?? []).flatMap(b => [toMin(b.start), toMin(b.end)]),
      ...(leadsByDay.get(d) ?? []).map(l => toMin(l.time)),
    ];
  });
  const h0 = Math.min(8, ...marks.map(m => Math.floor(m / 60)));
  const h1 = Math.max(19, ...marks.map(m => Math.ceil(m / 60)));
  const hours = Array.from({ length: h1 - h0 }, (_, i) => h0 + i);
  const y = (hhmm: string) => ((toMin(hhmm) - h0 * 60) / 60) * HOUR_PX;
  const span = (a: string, b: string) => Math.max(14, ((toMin(b) - toMin(a)) / 60) * HOUR_PX);
  const nowMin = now ? fmtClock(now) : null;
  const weekEnd = cols[cols.length - 1];

  return (
    <>
      <section aria-label="Schedule summary" className="rounded-2xl border border-border bg-surface p-6">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <dl className="grid grid-cols-2 gap-x-10 gap-y-3 sm:grid-cols-4">
            {showMeetings ? (
              <>
                <Stat label="Meetings" value={allMeetings.length} dot="bg-secondary" />
                <div>
                  <dt className="text-[11px] text-fg-muted">Time in meetings</dt>
                  <dd className="mt-0.5 font-mono text-2xl font-semibold tabular-nums text-fg">{meetingMins ? durText(meetingMins) : '—'}</dd>
                </div>
                <Stat label="Leads during meetings" value={inMeeting.length} sub="not measured" />
              </>
            ) : (
              <>
                <Stat label="Days on shift" value={schedule.days.filter(d => d.shift).length} />
                <Stat label="Breaks" value={schedule.days.reduce((n, d) => n + d.breaks.length, 0)} />
              </>
            )}
            <Stat label="Leads during breaks" value={onBreak.length} sub="not measured" />
          </dl>
          {showMeetings && <span className={cn('inline-flex items-center gap-1.5 rounded-md px-2 py-1 text-[11px] font-semibold', schedule.calendar ? 'bg-secondary/15 text-secondary' : 'bg-border text-fg-muted')}>
            <CalendarDays size={12} /> {schedule.calendar ? 'Google Calendar connected' : 'No Google Calendar connected'}
          </span>}
        </div>
        <p className="mt-5 border-t border-border pt-3 text-xs text-fg-dim">
          {showMeetings && schedule.calendar
            ? 'Meetings come from her Google Calendar (busy times only, no titles). Leads that arrive during a meeting or a break are left out of Speed to Lead. The calendar refreshes every 10 minutes.'
            : 'Breaks come from the Start of Day check-in through Viktor. Leads that arrive during a break are left out of Speed to Lead.'}
        </p>
      </section>

      <section aria-label="Week calendar" className="rounded-2xl border border-border bg-surface">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-3">
          <div className="flex items-center gap-1">
            <button type="button" onClick={() => setWi(i => Math.max(0, i - 1))} disabled={wi <= 0} aria-label="Previous week"
              className="rounded-md p-1.5 text-fg-muted transition-colors hover:bg-surface-2 hover:text-fg disabled:opacity-30 disabled:hover:bg-transparent"><ChevronLeft size={16} /></button>
            <button type="button" onClick={() => setWi(i => Math.min(weeks.length - 1, i + 1))} disabled={wi >= weeks.length - 1} aria-label="Next week"
              className="rounded-md p-1.5 text-fg-muted transition-colors hover:bg-surface-2 hover:text-fg disabled:opacity-30 disabled:hover:bg-transparent"><ChevronRight size={16} /></button>
            <h2 className="ml-2 text-sm font-semibold text-fg">{fmtShort(week)} – {fmtShort(weekEnd)}</h2>
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-fg-muted">
            {showMeetings && <span className="inline-flex items-center gap-1.5"><span className="h-3 w-3 rounded-sm border-l-2 border-secondary bg-secondary/25" /> Meeting</span>}
            <span className="inline-flex items-center gap-1.5"><span className="h-3 w-3 rounded-sm bg-[repeating-linear-gradient(135deg,var(--color-border-strong)_0_3px,transparent_3px_6px)]" /> Break</span>
            <span className="inline-flex items-center gap-1.5"><span className="h-3 w-3 rounded-sm bg-white/[0.05] ring-1 ring-border" /> Shift</span>
            <span className="mx-1 h-3 w-px bg-border" />
            {([
              ['dialled', LEAD_STYLE.dialled.label],
              ['late', LEAD_STYLE.late.label],
              ['never', LEAD_STYLE.never.label],
              ['selfBooked', 'paid before a call'],
              ...(showMeetings ? [['meeting', 'lead in a meeting'] as const] : []),
              ['break', 'lead on a break'],
            ] as const).map(([o, label]) => (
              <span key={o} className="inline-flex items-center gap-1.5"><span className={cn('h-2.5 w-2.5 rounded-full border-2', LEAD_STYLE[o].dot)} /> {label}</span>
            ))}
          </div>
        </div>

        <div className="overflow-x-auto">
          <div className="grid min-w-[760px]" style={{ gridTemplateColumns: `52px repeat(${cols.length}, minmax(0, 1fr))` }}>
            <div className="border-b border-border" />
            {cols.map(d => {
              const sd = dayMap.get(d);
              const n = showMeetings ? sd?.meetings.length ?? 0 : 0;
              return (
                <div key={d} className={cn('border-b border-l border-border px-3 py-2', d === today && 'bg-pink/[0.06]')}>
                  <div className={cn('text-xs font-semibold', d === today ? 'text-pink' : 'text-fg')}>{fmtDay(d).replace(/ \w+$/, '')}</div>
                  <div className="mt-0.5 truncate text-[10px] text-fg-dim">
                    {!dayMap.has(d) ? 'Outside selected dates'
                      : sd?.off ? 'Off'
                      : sd?.shift ? `${sd.shift.start}–${sd.shift.end}${n ? ` · ${plural(n, 'meeting')}` : ''}`
                      : n ? plural(n, 'meeting') : 'No check-in'}
                  </div>
                </div>
              );
            })}

            <div className="relative" style={{ height: hours.length * HOUR_PX }}>
              {hours.map(h => (
                <span key={h} className="absolute right-2 -translate-y-1/2 font-mono text-[10px] tabular-nums text-fg-dim" style={{ top: (h - h0) * HOUR_PX }}>{h === h0 ? '' : `${String(h).padStart(2, '0')}:00`}</span>
              ))}
            </div>
            {cols.map(d => {
              const sd = dayMap.get(d);
              const dayLeads = leadsByDay.get(d) ?? [];
              let lastY = -100, lane = 0;
              return (
                <div key={d} className={cn('relative border-l border-border', !dayMap.has(d) && 'bg-bg/40', d === today && 'bg-pink/[0.03]')} style={{ height: hours.length * HOUR_PX }}>
                  {hours.map(h => <div key={h} className="absolute inset-x-0 border-t border-border/40" style={{ top: (h - h0) * HOUR_PX }} />)}
                  {sd?.shift && (
                    <div className="absolute inset-x-1 rounded-md bg-white/[0.035] ring-1 ring-inset ring-border" style={{ top: y(sd.shift.start), height: span(sd.shift.start, sd.shift.end) }}>
                      {toMin(sd.shift.start) < toMin(SPEED_DAY_START) && toMin(sd.shift.end) > toMin(SPEED_DAY_START) && (
                        <Tooltip always label={`Speed to Lead is measured from ${SPEED_DAY_START}`} className="absolute inset-x-0 border-t border-dashed border-fg-dim/50" style={{ top: y(SPEED_DAY_START) - y(sd.shift.start) }}><span /></Tooltip>
                      )}
                    </div>
                  )}
                  {sd?.breaks.map(b => (
                    <Tooltip key={`b${b.start}`} always label={`Break ${b.start}–${b.end}`}
                      className="absolute inset-x-2 overflow-hidden rounded bg-[repeating-linear-gradient(135deg,var(--color-border-strong)_0_3px,transparent_3px_6px)] px-1.5 py-0.5 text-[10px] font-medium text-fg-muted"
                      style={{ top: y(b.start), height: span(b.start, b.end) }}>Break</Tooltip>
                  ))}
                  {showMeetings && sd?.meetings.map(m => (
                    <Tooltip key={`m${m.start}`} always label={`Meeting ${m.start}–${m.end} (${durText(toMin(m.end) - toMin(m.start))})`}
                      className="absolute left-2 right-6 overflow-hidden rounded border-l-2 border-secondary bg-secondary/20 px-1.5 py-0.5 text-[10px] leading-tight text-fg"
                      style={{ top: y(m.start), height: span(m.start, m.end) }}>
                      <span className="font-semibold">Meeting</span>
                      {toMin(m.end) - toMin(m.start) >= 30 && <span className="block font-mono text-fg-muted">{m.start}–{m.end}</span>}
                    </Tooltip>
                  ))}
                  {dayLeads.map(l => {
                    const top = y(l.time);
                    lane = top - lastY < 10 ? lane + 1 : 0;
                    lastY = top;
                    // The meeting or break an excused lead arrived in, for the hover card.
                    const t = toMin(l.time);
                    const during = l.outcome === 'meeting' ? sd?.meetings.find(m => t >= toMin(m.start) && t < toMin(m.end))
                      : l.outcome === 'break' ? sd?.breaks.find(b => t >= toMin(b.start) && t < toMin(b.end)) : undefined;
                    return <LeadDot key={l.source_id} lead={l} client={byId.get(l.client_id)} during={during} top={top} right={6 + lane * 12} />;
                  })}
                  {d === today && nowMin && toMin(nowMin) >= h0 * 60 && toMin(nowMin) <= h1 * 60 && (
                    <div className="pointer-events-none absolute inset-x-0 z-20 border-t-2 border-pink" style={{ top: y(nowMin) }}>
                      <span className="absolute -left-1 -top-[5px] h-2 w-2 rounded-full bg-pink" />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </section>

      <div className={cn('grid gap-6', showMeetings && 'xl:grid-cols-2')}>
        {showMeetings && <section aria-label="Meetings" className="rounded-2xl border border-border bg-surface p-6">
          <h2 className="inline-flex items-center gap-2 text-base font-bold text-fg"><CalendarDays size={16} className="text-secondary" /> Meetings</h2>
          <p className="mt-0.5 text-xs text-fg-muted">From her Google Calendar, selected dates, newest first</p>
          {allMeetings.length === 0 ? (
            <p className="mt-4 text-xs text-fg-dim">{schedule.calendar ? 'No meetings in this range.' : 'Her Google Calendar isn’t connected.'}</p>
          ) : (
            <ul className="mt-4 max-h-80 divide-y divide-border/60 overflow-y-auto pr-1 text-sm">
              {[...allMeetings].reverse().map(m => (
                <li key={`${m.date}${m.start}`} className="flex items-center justify-between gap-3 py-2">
                  <span className="text-fg">{fmtDay(m.date)}</span>
                  <span className="font-mono tabular-nums text-fg-muted">{m.start}–{m.end} <span className="ml-2 inline-block w-14 text-right text-fg-dim">{durText(m.mins)}</span></span>
                </li>
              ))}
            </ul>
          )}
        </section>}

        <section aria-label="Leads not measured" className="rounded-2xl border border-border bg-surface p-6">
          <h2 className="text-base font-bold text-fg">Leads not measured</h2>
          <p className="mt-0.5 text-xs text-fg-muted">{showMeetings ? 'Arrived while she was in a meeting or on a break' : 'Arrived while she was on a break'}</p>
          {inMeeting.length + onBreak.length === 0 ? (
            <p className="mt-4 text-xs text-fg-dim">None in this range.</p>
          ) : (
            <ul className="mt-4 max-h-80 divide-y divide-border/60 overflow-y-auto pr-1 text-sm">
              {[...inMeeting, ...onBreak].sort((a, b) => b.day.localeCompare(a.day) || b.time.localeCompare(a.time)).map(l => {
                const c = byId.get(l.client_id);
                return (
                  <li key={l.source_id} className="flex items-center justify-between gap-3 py-2">
                    <span className="flex min-w-0 items-center gap-2.5">
                      {c && <Badge c={c} />}
                      <span className="min-w-0">
                        <a href={ghlContact(l.client_id, l.source_id)} target="_blank" rel="noreferrer" className="block truncate font-medium text-fg hover:text-pink">{l.name}</a>
                        <span className="block truncate text-[11px] text-fg-dim">{c?.client_name ?? ''}</span>
                      </span>
                    </span>
                    <span className="shrink-0 text-right">
                      <span className="block font-mono text-xs tabular-nums text-fg-muted">{fmtShort(l.day)} · {l.time}</span>
                      <span className={cn('text-[10px] font-semibold uppercase tracking-wide', l.outcome === 'meeting' ? 'text-secondary' : 'text-fg-dim')}>{l.outcome === 'meeting' ? 'In a meeting' : 'On a break'}</span>
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    </>
  );
}

// One lead on the schedule: a dot at the time it arrived, opening the contact in GHL. Hover
// or focus shows a card with the lead's details. The card is portalled to <body> with fixed
// coordinates, so it never adds scrollbars to the calendar or gets clipped by it.
function LeadDot({ lead: l, client, during, top, right }: {
  lead: ScheduleLead; client?: ClientOption; during?: { start: string; end: string }; top: number; right: number;
}) {
  const dotRef = useRef<HTMLAnchorElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const st = LEAD_STYLE[l.outcome];
  const close = () => { setOpen(false); setPos(null); };

  // Place the card beside the dot: to its left if there's room (dots sit on the right of a
  // day), else to its right; vertically centred on it, kept inside the window.
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const d = dotRef.current?.getBoundingClientRect(), c = cardRef.current?.getBoundingClientRect();
      if (!d || !c) return;
      const gap = 10, pad = 8;
      const left = d.left - gap - c.width >= pad ? d.left - gap - c.width : Math.min(d.right + gap, window.innerWidth - c.width - pad);
      const top = Math.min(Math.max(d.top + d.height / 2 - c.height / 2, pad), window.innerHeight - c.height - pad);
      setPos({ left, top });
    };
    place();
    const hide = () => { setOpen(false); setPos(null); };
    window.addEventListener('scroll', hide, true);
    window.addEventListener('resize', hide);
    return () => { window.removeEventListener('scroll', hide, true); window.removeEventListener('resize', hide); };
  }, [open]);

  const tone = l.outcome === 'dialled' ? 'text-green' : l.outcome === 'late' ? 'text-yellow' : l.outcome === 'never' ? 'text-red' : l.outcome === 'meeting' ? 'text-secondary' : 'text-fg-muted';
  const outcome = l.outcome === 'dialled' ? `Dialled within ${SPEED_TO_LEAD_MINUTES} min`
    : l.outcome === 'late' ? 'Dialled late'
    : l.outcome === 'never' ? 'Never phoned that day'
    : l.outcome === 'selfBooked' ? 'Paid before a call, not counted'
    : l.outcome === 'meeting' ? 'Not measured: in a meeting'
    : 'Not measured: on a break';
  const rows: [string, string][] = [
    ['Arrived', `${fmtDay(l.day)}, ${l.time}`],
    ...(l.dialledAt ? [['First dial', `${l.dialledAt}${l.minsToDial != null ? ` (after ${durText(l.minsToDial)})` : ''}${l.dialledBy ? ` by ${l.dialledBy}` : ''}`] as [string, string]] : []),
    ...(l.dialledAt ? [['Connected', l.connected ? `Yes, a call of 60s+ within ${SPEED_TO_LEAD_MINUTES} min` : 'No']] as [string, string][] : []),
    ...(during ? [[l.outcome === 'meeting' ? 'Meeting' : 'Break', `${during.start}–${during.end}`]] as [string, string][] : []),
  ];

  return (
    <>
      <a ref={dotRef} href={ghlContact(l.client_id, l.source_id)} target="_blank" rel="noreferrer" aria-label={`${l.name}, ${l.time}, ${outcome}`}
        onMouseEnter={() => setOpen(true)} onMouseLeave={close} onFocus={() => setOpen(true)} onBlur={close}
        className="group/dot absolute z-10 -mt-[9px] p-1" style={{ top, right: right - 4 }}>
        <span className={cn('block h-2.5 w-2.5 rounded-full border-2 ring-2 ring-surface transition-transform group-hover/dot:scale-150', st.dot)} />
      </a>
      {open && createPortal(
        <div ref={cardRef} role="tooltip"
          className="pointer-events-none fixed z-[100] w-72 rounded-xl border border-border-strong bg-surface-2 p-3.5 text-xs shadow-2xl shadow-black/50"
          style={{ left: pos?.left ?? -9999, top: pos?.top ?? -9999, visibility: pos ? 'visible' : 'hidden' }}>
          <div className="flex items-start gap-2.5">
            {client && <Badge c={client} />}
            <div className="min-w-0">
              <div className="truncate text-sm font-semibold text-fg">{l.name}</div>
              <div className="truncate text-fg-muted">{client?.client_name ?? 'Unknown account'}</div>
            </div>
          </div>
          <div className={cn('mt-3 flex items-center gap-1.5 font-semibold', tone)}>
            <span className={cn('h-2 w-2 shrink-0 rounded-full border-2', st.dot)} /> {outcome}
          </div>
          <dl className="mt-2 space-y-1 border-t border-border pt-2">
            {rows.map(([k, v]) => (
              <div key={k} className="flex gap-3">
                <dt className="w-20 shrink-0 text-fg-dim">{k}</dt>
                <dd className="min-w-0 text-fg">{v}</dd>
              </div>
            ))}
          </dl>
          <p className="mt-2.5 border-t border-border pt-2 text-[11px] text-fg-dim">Click the dot to open the contact in GHL</p>
        </div>,
        document.body,
      )}
    </>
  );
}
