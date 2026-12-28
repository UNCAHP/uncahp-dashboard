import { supabase, supabaseAdmin } from './supabase';
import type { DateRange } from './queries';
import { SPEED_TO_LEAD_MINUTES, SPEED_DAY_START, SPEED_WEEKDAYS_ONLY, SPEED_CLOSED_DAYS, SPEED_EXCLUDED_LEADS, UNQUALIFIED_SEEN_BY, hasRefTag, hasUnqualifiedTag, isTrackedSetter } from './csrConstants';
import { isTestLead } from '@/lib/testLeads';
import { getAssignmentHistory, ownerOn, ownersBetween } from './csrAssignments';
import { getCalendarBusy } from './calendarBusy';

// ─── Speed to Lead ───────────────────────────────────────────────────────────
// "% of new leads with an outbound dial within 30 min of enquiry, during setter shifts".
//
//   A NEW LEAD  — a GHL contact created in range that has a phone number AND a campaign
//                 REF tag (csrConstants.REF_TAG_RE). Untagged contacts and reactivation
//                 lists aren't new enquiries.
//   MEASURED    — only on a weekday, from 10:30 (SPEED_DAY_START) — the morning goes on the
//                 overnight backlog — and only if it arrived while someone responsible was
//                 on shift (csr_shifts, written daily by Viktor after the Start of Day
//                 check-in; London time):
//                 the client's assigned setter ON THAT DAY (client_csr_assignments, falling
//                 back to clients.csr_key) must have worked that day. Covers aren't
//                 tracked: a lead on the account of a setter who was off that day, on an
//                 account with no setter, arriving outside that setter's own shift
//                 (before she starts or after she finishes), or arriving while she was on
//                 a break (lunch, sent by Viktor), isn't measured.
//   SELF-BOOKED — a lead that paid a deposit within the 30-minute window, before anyone
//                 dialled, sorted itself out and is left out of the measure. A lead that
//                 paid later without a call is still a missed response; one that paid
//                 after a call stays in — that's the KPI working.
//   ATTEMPTED   — an outbound dial within 30 min, answered or not. This is the scored KPI:
//                 a setter can't make a lead pick up. A lead nobody phoned is a MISS.
//   CONNECTED   — a completed outbound call of ≥60s within 30 min (the same bar as a
//                 "conversation"). Shown alongside as the outcome; not scored.
//
// Only calls made on the day the lead arrived count; a call on a later day leaves the lead
// "never phoned" for that day. Credit for an attempt goes to whoever dialled first.
// Accountability for a lead always goes to the account's assigned setter for that day, and
// only for leads that arrive during her shift. Nobody is measured on a colleague's accounts.

export const CONVERSATION_MIN_SEC = 60;

// London-local helpers.
const londonDate = (iso: string): string => {
  const p = new Date(iso).toLocaleDateString('en-GB', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).split('/');
  return `${p[2]}-${p[1]}-${p[0]}`;
};
const londonClock = (iso: string): string =>
  new Date(iso).toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hour12: false });

// Was this lead tagged unqualified on the London day it arrived? See UNQUALIFIED_TAGS.
const nextDay = (day: string): string => new Date(Date.parse(`${day}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
function unqualifiedThatDay(l: { tags: unknown; updated: string | null; unq_seen: string | null }, day: string): boolean {
  if (!hasUnqualifiedTag(l.tags)) return false;
  if (l.updated && londonDate(l.updated) <= day) return true;   // not touched since that day
  if (!l.unq_seen) return false;
  const seenDay = londonDate(l.unq_seen);
  return seenDay <= day || (seenDay === nextDay(day) && londonClock(l.unq_seen) < UNQUALIFIED_SEEN_BY);
}

// Saturday or Sunday, for a London yyyy-mm-dd.
export const isWeekend = (day: string): boolean => {
  const dow = new Date(`${day}T12:00:00Z`).getUTCDay();
  return dow === 0 || dow === 6;
};
// Days Speed to Lead isn't measured on at all: weekends, and days the team is closed.
export const offTrackDay = (day: string): boolean =>
  (SPEED_WEEKDAYS_ONLY && isWeekend(day)) || SPEED_CLOSED_DAYS.includes(day.slice(0, 10));

// Supabase caps a select at 1000 rows; page through anything that can exceed it. Every
// paged query must end its ORDER BY on a unique column (.order('id')): without one,
// Postgres may return rows in a different order per page, so pages overlap and rows go
// missing — which made Speed to Lead change from one page load to the next. Order by the
// date column the query filters on first, so Postgres uses that index rather than walking
// the primary key (slow enough to hit the statement timeout on big tables).
export async function pageAll<T>(build: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await build(from, from + 999);
    if (error) throw error;
    out.push(...(data ?? []));
    if (!data || data.length < 1000) break;
  }
  return out;
}

export type ShiftBreak = { start: string; end: string; meeting?: boolean }; // meeting: from her Google Calendar
export type Shift = { date: string; csr: string; start: string; end: string; off: boolean; breaks: ShiftBreak[] };

export async function getShifts(range: DateRange): Promise<Shift[]> {
  const read = (cols: string) => supabaseAdmin
    .from('csr_shifts')
    .select(cols)
    .gte('shift_date', range.since)
    .lte('shift_date', range.until)
    .order('shift_date')
    .order('shift_start');
  // Before migration 0023 there's no breaks column; read shifts without it.
  const [first, busy] = await Promise.all([read('shift_date, csr_key, shift_start, shift_end, off, breaks'), getCalendarBusy(range)]);
  let res = first;
  if (res.error) res = await read('shift_date, csr_key, shift_start, shift_end, off');
  const rows = (res.data ?? []) as unknown as { shift_date: string; csr_key: string; shift_start: string | null; shift_end: string | null; off: boolean; breaks?: unknown }[];
  // Meetings in a setter's Google Calendar count as breaks (see calendarBusy.ts).
  const meetings = (csr: string, date: string): ShiftBreak[] =>
    (busy.get(csr) ?? []).filter(b => b.date === date).map(b => ({ start: b.start, end: b.end, meeting: true }));
  return rows.map(r => ({
    date: r.shift_date,
    csr: r.csr_key,
    start: r.off ? '' : String(r.shift_start ?? '').slice(0, 5),
    end: r.off ? '' : String(r.shift_end ?? '').slice(0, 5),
    off: !!r.off || !r.shift_start || !r.shift_end,
    breaks: Array.isArray(r.breaks)
      ? (r.breaks as { start?: unknown; end?: unknown }[]).filter(b => typeof b?.start === 'string' && typeof b?.end === 'string').map(b => ({ start: String(b.start).slice(0, 5), end: String(b.end).slice(0, 5) }))
      : [],
  })).map(s => s.off ? s : { ...s, breaks: [...s.breaks, ...meetings(s.csr, s.date)].sort((a, b) => a.start.localeCompare(b.start)) });
}

// One evaluated lead — everything the views need, computed once.
export type LeadEval = {
  client_id: string;
  source_id: string;
  name: string;
  arrivedAt: string;           // ISO
  day: string;                 // London yyyy-mm-dd
  responsible: string;         // csr key accountable for this lead (see header)
  assigned: string | null;     // the account's owner on the day the lead arrived
  cover: boolean;              // responsible ≠ that owner
  firstDialAt: string | null;
  firstDialBy: string | null;  // display name of whoever dialled first
  minsToDial: number | null;
  attempted: boolean;          // dialled ≤30m
  connected: boolean;          // completed ≥60s call ≤30m
  paidAt: string | null;       // first succeeded deposit, if any
  selfBooked: boolean;         // paid ≤30m after enquiry, before any dial → not measured
};

type ClientAssign = { client_id: string; csr: string | null };

// A lead left out because it arrived while its setter was on a break or in a meeting.
export type ExcusedLead = { client_id: string; source_id: string; name: string; arrivedAt: string; day: string; csr: string; reason: 'break' | 'meeting' };

// Evaluate every measurable new lead for the given clients in range. Pass `excused` to also
// collect the leads left out because their setter was on a break or in a meeting.
export async function evaluateLeads(clients: ClientAssign[], range: DateRange, excused?: ExcusedLead[]): Promise<LeadEval[]> {
  const ids = clients.map(c => c.client_id).filter(Boolean);
  if (ids.length === 0) return [];
  const assigned = new Map(clients.map(c => [c.client_id, c.csr]));

  const [contacts, calls, shifts, txns, history] = await Promise.all([
    pageAll<{ location_id: string; source_id: string; first_name: string | null; last_name: string | null; email: string | null; date_added: string | null; phone: string | null; tags: unknown; updated: string | null; unq_seen: string | null; stage_skip: unknown }>((f, t) =>
      supabase.from('ghl_contacts')
        .select('location_id, source_id, first_name, last_name, email, date_added, phone, tags, updated:metadata->>dateUpdated, unq_seen:metadata->>unqualifiedSeenAt, stage_skip:metadata->stageSkip')
        .in('location_id', ids)
        .gte('date_added', `${range.since}T00:00:00Z`)
        .lte('date_added', `${range.until}T23:59:59Z`)
        .order('date_added')
        .order('id')
        .range(f, t)),
    // No upper bound: a lead near the end of the range may be dialled after it.
    pageAll<{ location_id: string; contact_source_id: string | null; user_name: string | null; user_id: string | null; call_at: string | null; status: string | null; duration_sec: number | null }>((f, t) =>
      supabaseAdmin.from('csr_calls')
        .select('location_id, contact_source_id, user_name, user_id, call_at, status, duration_sec')
        .in('location_id', ids)
        .eq('direction', 'outbound')
        .gte('call_at', `${range.since}T00:00:00Z`)
        .order('call_at')
        .order('id')
        .range(f, t)),
    getShifts(range),
    pageAll<{ contact_source_id: string | null; charge_created_at: string | null }>((f, t) =>
      supabase.from('ghl_transactions')
        .select('contact_source_id, charge_created_at')
        .in('location_id', ids)
        .eq('status', 'succeeded')
        .gte('charge_created_at', `${range.since}T00:00:00Z`)
        .order('charge_created_at')
        .order('id')
        .range(f, t)),
    getAssignmentHistory(),
  ]);

  // Earliest succeeded deposit per contact.
  const firstPaid = new Map<string, string>();
  for (const t of txns) {
    if (!t.contact_source_id || !t.charge_created_at) continue;
    const prev = firstPaid.get(t.contact_source_id);
    if (!prev || t.charge_created_at < prev) firstPaid.set(t.contact_source_id, t.charge_created_at);
  }

  // Earliest attempt + earliest connected call per contact.
  const firstCall = new Map<string, { at: string; by: string }>();
  const firstConnected = new Map<string, string>();
  for (const c of calls) {
    if (!c.contact_source_id || !c.call_at) continue;
    const prev = firstCall.get(c.contact_source_id);
    if (!prev || c.call_at < prev.at) firstCall.set(c.contact_source_id, { at: c.call_at, by: c.user_name || c.user_id || '(unknown)' });
    if (c.status === 'completed' && (c.duration_sec ?? 0) >= CONVERSATION_MIN_SEC) {
      const pc = firstConnected.get(c.contact_source_id);
      if (!pc || c.call_at < pc) firstConnected.set(c.contact_source_id, c.call_at);
    }
  }

  // Shifts by day, on-shift ones only, earliest start first. Setters who aren't tracked
  // for Speed to Lead can't be responsible for a lead, so their shifts don't count here.
  const byDay = new Map<string, Shift[]>();
  for (const s of shifts) {
    if (s.off || !isTrackedSetter(s.csr) || offTrackDay(s.date)) continue;
    const l = byDay.get(s.date) ?? [];
    l.push(s);
    byDay.set(s.date, l);
  }
  for (const l of byDay.values()) l.sort((a, b) => a.start.localeCompare(b.start) || a.csr.localeCompare(b.csr));

  const out: LeadEval[] = [];
  for (const l of contacts) {
    if (!l.date_added || !String(l.phone ?? '').trim() || !hasRefTag(l.tags)) continue;
    if (isTestLead(l)) continue; // the team's own test submissions aren't leads
    if (l.source_id in SPEED_EXCLUDED_LEADS) continue; // taken out by hand
    const day = londonDate(l.date_added);
    const t = londonClock(l.date_added);
    if (unqualifiedThatDay(l, day)) continue; // tagged unqualified the day it came in
    if (Object.values((l.stage_skip ?? {}) as Record<string, string>).some(at => londonDate(at) === day)) continue; // moved to Manual / Unqualified / Long Term Nurture / Dead that day
    // The measured part of a shift runs from 10:30 (or its start, if later) to its end.
    const on = (byDay.get(day) ?? []).filter(s => t >= (s.start > SPEED_DAY_START ? s.start : SPEED_DAY_START) && t < s.end);
    if (on.length === 0) continue; // weekend, before 10:30, or nobody on shift → not measured

    const fc = firstCall.get(l.source_id);
    const dial = fc && fc.at > l.date_added && londonDate(fc.at) === day ? fc : null;

    const dated = ownerOn(history, l.location_id, day);
    const own = dated === undefined ? assigned.get(l.location_id) ?? null : dated;
    // Only the assigned setter answers for a lead, and only while she's on shift — not
    // before she starts, after she finishes, or while she's on a break (lunch) or in a
    // meeting in her Google Calendar.
    const ownShift = own ? on.find(s => s.csr === own) : undefined;
    if (!own || !ownShift) continue;
    const onBreak = ownShift.breaks.find(b => t >= b.start && t < b.end);
    if (onBreak) {
      excused?.push({
        client_id: l.location_id, source_id: l.source_id,
        name: `${l.first_name ?? ''} ${l.last_name ?? ''}`.trim() || '(no name)',
        arrivedAt: l.date_added, day, csr: own, reason: onBreak.meeting ? 'meeting' : 'break',
      });
      continue;
    }
    const responsible = own;

    const mins = dial ? (Date.parse(dial.at) - Date.parse(l.date_added)) / 60000 : null;
    const conn = firstConnected.get(l.source_id);
    const paidAt = firstPaid.get(l.source_id) ?? null;
    const selfBooked = !!paidAt && paidAt > l.date_added
      && (Date.parse(paidAt) - Date.parse(l.date_added)) / 60000 <= SPEED_TO_LEAD_MINUTES
      && (!dial || paidAt < dial.at);
    out.push({
      client_id: l.location_id,
      source_id: l.source_id,
      name: `${l.first_name ?? ''} ${l.last_name ?? ''}`.trim() || '(no name)',
      arrivedAt: l.date_added,
      day,
      responsible,
      assigned: own,
      cover: responsible !== own,
      firstDialAt: dial?.at ?? null,
      firstDialBy: dial?.by ?? null,
      minsToDial: mins == null ? null : Math.round(mins),
      attempted: mins != null && mins <= SPEED_TO_LEAD_MINUTES,
      connected: !!conn && conn > l.date_added && (Date.parse(conn) - Date.parse(l.date_added)) / 60000 <= SPEED_TO_LEAD_MINUTES,
      paidAt,
      selfBooked,
    });
  }
  return out.sort((a, b) => b.arrivedAt.localeCompare(a.arrivedAt));
}

// ─── Per-client summary (kept for the KPIs page + Call Tracking detail) ──────

export type CsrSpeedRow = {
  csr: string;         // display name of whoever dialled first
  called: number;      // leads this CSR was the first to phone
  within: number;      // ...within the 30-min target
  pct: number | null;
};

export type SpeedToLead = {
  leadsInHours: number;      // measured new leads (the denominator)
  phoned: number;            // ...that got any outbound call
  contactedWithin: number;   // ...dialled ≤30m (scored)
  connectedWithin: number;   // ...connected ≤30m (outcome)
  pct: number | null;
  neverCalled: number;
  selfBooked: number;        // paid a deposit ≤30m, before any call — left out of the measure
  medianMinutes: number | null;
  perCsr: CsrSpeedRow[];
  callsOnFile: number;       // rows in csr_calls for this client (0 ⇒ not synced yet)
};

export function summarise(all: LeadEval[]): Omit<SpeedToLead, 'callsOnFile'> {
  const selfBooked = all.filter(l => l.selfBooked).length;
  const leads = all.filter(l => !l.selfBooked);
  let phoned = 0, within = 0, connected = 0;
  const deltas: number[] = [];
  const perCsr = new Map<string, CsrSpeedRow>();
  for (const l of leads) {
    if (l.firstDialBy && l.minsToDial != null) {
      phoned++;
      deltas.push(l.minsToDial);
      const row = perCsr.get(l.firstDialBy) ?? { csr: l.firstDialBy, called: 0, within: 0, pct: null };
      row.called++;
      if (l.attempted) row.within++;
      perCsr.set(l.firstDialBy, row);
    }
    if (l.attempted) within++;
    if (l.connected) connected++;
  }
  for (const r of perCsr.values()) r.pct = r.called ? +((100 * r.within) / r.called).toFixed(1) : null;
  deltas.sort((a, b) => a - b);
  return {
    leadsInHours: leads.length,
    phoned,
    contactedWithin: within,
    connectedWithin: connected,
    pct: leads.length ? +((100 * within) / leads.length).toFixed(1) : null,
    neverCalled: leads.length - phoned,
    selfBooked,
    medianMinutes: deltas.length ? deltas[Math.floor(deltas.length / 2)] : null,
    perCsr: [...perCsr.values()].sort((a, b) => b.called - a.called),
  };
}

async function assignmentFor(clientId: string): Promise<string | null> {
  const { data } = await supabaseAdmin.from('clients').select('csr_key').eq('ghl_location_id', clientId).maybeSingle();
  return (data as { csr_key?: string | null } | null)?.csr_key ?? null;
}

export async function getSpeedToLead(clientId: string, range: DateRange): Promise<SpeedToLead> {
  if (!clientId) return { leadsInHours: 0, phoned: 0, contactedWithin: 0, connectedWithin: 0, pct: null, neverCalled: 0, selfBooked: 0, medianMinutes: null, perCsr: [], callsOnFile: 0 };
  const [csr, { count }] = await Promise.all([
    assignmentFor(clientId),
    supabaseAdmin.from('csr_calls').select('*', { count: 'exact', head: true }).eq('location_id', clientId),
  ]);
  const leads = await evaluateLeads([{ client_id: clientId, csr }], range);
  return { ...summarise(leads), callsOnFile: count ?? 0 };
}

// Call Tracking detail: the summary plus the lead-by-lead log.
export type ClientSpeed = SpeedToLead & { leads: LeadEval[]; assigned: string | null };

export async function getClientSpeed(clientId: string, range: DateRange): Promise<ClientSpeed> {
  const [csr, { count }] = await Promise.all([
    assignmentFor(clientId),
    supabaseAdmin.from('csr_calls').select('*', { count: 'exact', head: true }).eq('location_id', clientId),
  ]);
  const leads = await evaluateLeads([{ client_id: clientId, csr }], range);
  return { ...summarise(leads), callsOnFile: count ?? 0, leads, assigned: csr };
}

// ─── Call Tracking overview: one row per client ──────────────────────────────

export type ClientSpeedRow = {
  client_id: string;
  csr: string | null;
  leads: number;
  attempted: number;
  connected: number;
  neverCalled: number;
  selfBooked: number;
  pct: number | null;
};

// `evaluated` lets a caller that already ran evaluateLeads for the same clients and range
// reuse it instead of reading every contact and call again.
export async function getClientSpeedRows(clients: ClientAssign[], range: DateRange, evaluated?: LeadEval[]): Promise<ClientSpeedRow[]> {
  const leads = evaluated ?? await evaluateLeads(clients, range);
  const by = new Map<string, ClientSpeedRow>();
  for (const c of clients) by.set(c.client_id, { client_id: c.client_id, csr: c.csr, leads: 0, attempted: 0, connected: 0, neverCalled: 0, selfBooked: 0, pct: null });
  for (const l of leads) {
    const r = by.get(l.client_id);
    if (!r) continue;
    if (l.selfBooked) { r.selfBooked++; continue; }
    r.leads++;
    if (l.attempted) r.attempted++;
    if (l.connected) r.connected++;
    if (!l.firstDialBy) r.neverCalled++;
  }
  for (const r of by.values()) r.pct = r.leads ? +((100 * r.attempted) / r.leads).toFixed(1) : null;
  return [...by.values()];
}

// One setter's check-in for one day, with the leads they answered for that day.
export type ShiftRow = {
  date: string;
  csr: string;
  start: string;     // '' when off
  end: string;
  off: boolean;
  breaks: ShiftBreak[]; // lunch etc. — leads arriving then aren't measured
  leads: number;     // leads this setter was responsible for that day
  attempted: number;
  connected: number;
  neverCalled: number;
  pct: number | null;
  coverLeads: number; // ...of which came from covering someone else's client
};

// ─── Setters scorecard: one block per setter, across every client they answered for ──

export type SetterClientRow = {
  client_id: string;
  cover: boolean;     // a colleague's client this setter covered, not one of their own
  leads: number;
  attempted: number;
  connected: number;
  neverCalled: number;
  pct: number | null;
};

export type SetterCard = {
  csr: string;
  shifts: number;               // days on shift in the range
  leads: number;                // leads they were responsible for (own clients + cover)
  attempted: number;
  connected: number;
  neverCalled: number;
  selfBooked: number;
  pct: number | null;
  medianMinutes: number | null; // median minutes to first dial, of the leads that got one
  clients: SetterClientRow[];   // assigned clients first (even with no leads), then cover
  days: ShiftRow[];             // one per check-in in the range, oldest first
};

export async function getSetterScorecard(clients: ClientAssign[], range: DateRange, evaluated?: LeadEval[]): Promise<SetterCard[]> {
  const [shifts, leads, history] = await Promise.all([getShifts(range), evaluated ?? evaluateLeads(clients, range), getAssignmentHistory()]);
  const pctOf = (n: number, d: number) => (d ? +((100 * n) / d).toFixed(1) : null);

  type Acc = SetterCard & { mins: number[]; byClient: Map<string, SetterClientRow>; byDay: Map<string, ShiftRow> };
  const acc = new Map<string, Acc>();
  const get = (csr: string): Acc => {
    let a = acc.get(csr);
    if (!a) {
      a = { csr, shifts: 0, leads: 0, attempted: 0, connected: 0, neverCalled: 0, selfBooked: 0, pct: null, medianMinutes: null, clients: [], days: [], mins: [], byClient: new Map(), byDay: new Map() };
      acc.set(csr, a);
    }
    return a;
  };
  const clientRow = (a: Acc, client_id: string, cover: boolean): SetterClientRow => {
    let r = a.byClient.get(client_id);
    if (!r) { r = { client_id, cover, leads: 0, attempted: 0, connected: 0, neverCalled: 0, pct: null }; a.byClient.set(client_id, r); }
    return r;
  };

  // Every tracked setter with an assignment or a check-in appears, even with no leads. An
  // account reassigned within the range is listed as its own under each owner.
  for (const c of clients) {
    for (const o of ownersBetween(history, c.client_id, range.since, range.until) ?? [c.csr]) {
      if (o && isTrackedSetter(o)) clientRow(get(o), c.client_id, false);
    }
  }
  for (const s of shifts) {
    if (!isTrackedSetter(s.csr) || offTrackDay(s.date)) continue;
    const a = get(s.csr);
    if (!s.off) a.shifts++;
    a.byDay.set(s.date, { date: s.date, csr: s.csr, start: s.start, end: s.end, off: s.off, breaks: s.breaks, leads: 0, attempted: 0, connected: 0, neverCalled: 0, pct: null, coverLeads: 0 });
  }

  for (const l of leads) {
    const a = get(l.responsible);
    if (l.selfBooked) { a.selfBooked++; continue; }
    const targets = [a, clientRow(a, l.client_id, l.cover), a.byDay.get(l.day)];
    for (const t of targets) {
      if (!t) continue;
      t.leads++;
      if (l.attempted) t.attempted++;
      if (l.connected) t.connected++;
      if (!l.firstDialBy) t.neverCalled++;
    }
    const day = a.byDay.get(l.day);
    if (day && l.cover) day.coverLeads++;
    if (l.minsToDial != null) a.mins.push(l.minsToDial);
  }

  return [...acc.values()].map(a => {
    const sorted = [...a.mins].sort((x, y) => x - y);
    const clientRows = [...a.byClient.values()].map(r => ({ ...r, pct: pctOf(r.attempted, r.leads) }))
      .sort((x, y) => Number(x.cover) - Number(y.cover) || y.leads - x.leads);
    const days = [...a.byDay.values()].map(r => ({ ...r, pct: pctOf(r.attempted, r.leads) })).sort((x, y) => x.date.localeCompare(y.date));
    return {
      csr: a.csr, shifts: a.shifts, leads: a.leads, attempted: a.attempted, connected: a.connected, neverCalled: a.neverCalled, selfBooked: a.selfBooked,
      pct: pctOf(a.attempted, a.leads),
      medianMinutes: sorted.length ? sorted[Math.floor(sorted.length / 2)] : null,
      clients: clientRows, days,
    };
  }).sort((x, y) => y.leads - x.leads || x.csr.localeCompare(y.csr));
}

// ─── One setter's schedule: shifts, breaks, calendar meetings and leads, by day ──

export type ScheduleDay = {
  date: string;
  shift: { start: string; end: string } | null; // null when off or no check-in
  off: boolean;
  breaks: ShiftBreak[];                          // reported breaks (lunch etc.)
  meetings: ShiftBreak[];                        // from her Google Calendar
};
export type ScheduleLead = {
  client_id: string;
  source_id: string;
  name: string;
  day: string;
  time: string;                                  // London HH:MM it arrived
  outcome: 'dialled' | 'late' | 'never' | 'selfBooked' | 'meeting' | 'break';
  minsToDial: number | null;
  dialledAt: string | null;                      // London HH:MM of the first dial that day
  dialledBy: string | null;                      // who made it
  connected: boolean;                            // a 60s+ call within the window
};
export type SetterSchedule = {
  csr: string;
  calendar: boolean;                             // her Google Calendar is connected
  days: ScheduleDay[];                           // every day in the range, oldest first
  leads: ScheduleLead[];
};

export async function getSetterSchedule(csr: string, clients: ClientAssign[], range: DateRange): Promise<SetterSchedule> {
  const excused: ExcusedLead[] = [];
  const [shifts, busy, leads] = await Promise.all([getShifts(range), getCalendarBusy(range), evaluateLeads(clients, range, excused)]);
  const mine = new Map(shifts.filter(s => s.csr === csr).map(s => [s.date, s]));
  const meetings = busy.get(csr) ?? [];
  const days: ScheduleDay[] = [];
  for (let d = range.since; d <= range.until; d = nextDay(d)) {
    const s = mine.get(d);
    days.push({
      date: d,
      shift: s && !s.off ? { start: s.start, end: s.end } : null,
      off: !!s?.off,
      breaks: (s?.breaks ?? []).filter(b => !b.meeting),
      meetings: meetings.filter(m => m.date === d).map(m => ({ start: m.start, end: m.end, meeting: true })),
    });
  }
  const out: ScheduleLead[] = [
    ...leads.filter(l => l.responsible === csr).map(l => ({
      client_id: l.client_id, source_id: l.source_id, name: l.name, day: l.day, time: londonClock(l.arrivedAt),
      outcome: (l.selfBooked ? 'selfBooked' : l.attempted ? 'dialled' : l.firstDialBy ? 'late' : 'never') as ScheduleLead['outcome'],
      minsToDial: l.minsToDial,
      dialledAt: l.firstDialAt ? londonClock(l.firstDialAt) : null,
      dialledBy: l.firstDialBy,
      connected: l.connected,
    })),
    ...excused.filter(e => e.csr === csr).map(e => ({
      client_id: e.client_id, source_id: e.source_id, name: e.name, day: e.day, time: londonClock(e.arrivedAt),
      outcome: e.reason, minsToDial: null, dialledAt: null, dialledBy: null, connected: false,
    })),
  ].sort((a, b) => a.day.localeCompare(b.day) || a.time.localeCompare(b.time));
  return { csr, calendar: busy.has(csr), days, leads: out };
}
