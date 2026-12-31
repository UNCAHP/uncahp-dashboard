// Client-safe CSR KPI constants — no server/supabase imports, so client components can
// use these without pulling the DB client into the browser bundle.

export const SPEED_TO_LEAD_MINUTES = 30;

// When in the day Speed to Lead is measured (London time). Setters spend the start of
// their shift calling through the leads that came in overnight or over the weekend, so
// only leads arriving from 10:30 until the end of their shift count. Earlier leads, and
// every lead that arrives on a Saturday or Sunday (setters only cover accounts then), are
// left out. Shift times from Viktor's check-in are still read as they are.
export const SPEED_DAY_START = '10:30';
export const SPEED_WEEKDAYS_ONLY = true;
// Days the team is closed (London, yyyy-mm-dd), as on the UNCAHP Team Rota calendar.
// Speed to Lead isn't measured on them. Add each closure here.
export const SPEED_CLOSED_DAYS = [
  '2026-12-24', '2026-12-25', '2026-12-26', '2026-12-27', '2026-12-28',   // Closed Xmas
];
export const SPEED_WINDOW_TEXT = `Measured Monday to Friday, except days the team is closed (24 to 28 December 2026), from ${SPEED_DAY_START} until the end of the setter's shift. Leads tagged unqualified, or moved to the Manual (text only), Unqualified, Long Term Nurture or Dead Leads stage, on the day they came in are left out.`;

// Speed to Lead standard (%): at or above it is on target, below it isn't. No tiers —
// beating it is simply good. One place to change; every view reads this.
export const SPEED_TARGET_PCT = 70;
export const SPEED_TARGET_TEXT = `Standard: ${SPEED_TARGET_PCT}% — at or above is on target.`;

// A contact only counts as a NEW LEAD for Speed to Lead if it carries a campaign REF tag,
// e.g. "dlc-ec-01-aug26" — <client>-<offer>-<nn>-<monYY>. That's what every ad / funnel
// enquiry gets on the way in. Untagged contacts (manual adds, imports) and campaign tags
// without the numbered slot (e.g. "reactivation-hifu-sep26") are not new enquiries.
export const REF_TAG_RE = /^[a-z0-9&]+-[a-z0-9]+-\d{2}-[a-z]{3}\d{2}$/i;
export const hasRefTag = (tags: unknown): boolean =>
  Array.isArray(tags) && tags.some(t => typeof t === 'string' && REF_TAG_RE.test(t.trim()));

// Individual leads taken out of Speed to Lead by hand (a one-off the setter shouldn't
// answer for). Keyed by the GHL contact id (ghl_contacts.source_id). The lead still counts
// everywhere else (opt-ins, funnels); only Speed to Lead skips it. Note why on each line.
export const SPEED_EXCLUDED_LEADS: Record<string, string> = {
  WILQApbs6CHxwvQQZmOG: 'Skin and Heal, julia f, 2026-11-04 11:59: slipped through, taken out on request',
  '0BPIbXhFGgh9sZQC1qoV': 'Sciene London, ben hodgson, 2026-11-13 17:28: invalid number (+4475546623), taken out on request',
  nZ3xWtSlZuz6iRqtSj7V: 'TAG Aesthetics (Nadia), jennifer hartland, 2026-12-08 12:11: said she didn\'t want booking (no money right now), moved to Long Term Nurture that day; taken out on request',
  kY4LHlIladxIoYVf0Xre: 'Maldon Skin Clinic, jakki bannister, 2026-12-31 12:02: Alexis had no WiFi 12:00-12:52, taken out on request',
  Xx1ybKQOpztWCbcxWbaq: 'Maldon Skin Clinic, beth lima, 2026-12-31 12:11: Alexis had no WiFi 12:00-12:52, taken out on request',
};

// Leads a setter tags "unqualified" on the day they came in (wrong area, not eligible,
// no budget…) leave Speed to Lead: there was nothing to win, so the setter isn't scored on
// them either way. A tag added on a later day doesn't count, so a lead can't be taken out
// after the fact. GHL doesn't record when a tag was added, so "that day" is known when:
//   • GHL shows the contact wasn't changed after its arrival day, or
//   • the sync first saw the tag before UNQUALIFIED_SEEN_BY (London) the next morning
//     (the 06:00 sync picks up everything tagged the day before).
export const UNQUALIFIED_TAGS = ['unqualified'];

// Pipeline stages that take a lead out the same way, when it's moved into one on the day
// it came in: "Manual" holds leads who only want to be texted (no call), "Unqualified"
// the ones there's nothing to book, and "Long Term Nurture" / "Dead Leads" the ones who
// said no over text (not now, no budget, not interested), often before a call was due.
// Matched on the stage name, ignoring emoji and case, so every client's copy of the
// pipeline counts. The sync keeps the time a lead was moved into one even after it moves
// on, so a later stage change doesn't bring it back. A move on a later day doesn't count.
export const SPEED_SKIP_STAGES = ['manual', 'unqualified', 'long term nurture', 'dead leads', 'dead'];
export const stageKey = (name: string | null | undefined): string =>
  String(name ?? '').toLowerCase().replace(/[^a-z ]/g, '').trim();
export const UNQUALIFIED_SEEN_BY = '09:00';
export const hasUnqualifiedTag = (tags: unknown): boolean =>
  Array.isArray(tags) && tags.some(t => typeof t === 'string' && UNQUALIFIED_TAGS.includes(t.trim().toLowerCase()));

// Confirmed bookings + Phone booking ratio on the CSR scorecard. These no longer come from
// the (archived) in-dashboard booking log — they're synced daily from the Appointment
// Setting Tracker sheet into csr_sheet_bookings. Set to false to park both columns as
// "not tracked" again, e.g. if the sheet stops being maintained.
export const BOOKINGS_KPIS_ENABLED = true;

// The appointment setters, keyed the way csr_shifts / csr_sheet_* key them (lowercased
// first name). Used by the client form's "Assigned setter" picker.
export const CSR_SETTERS: { key: string; label: string }[] = [
  { key: 'cathy', label: 'Cathy' },
  { key: 'alexis', label: 'Alexis' },
  { key: 'maddie', label: 'Maddie' },
];

// Setters who also lead other setters, and whose dashboards they can open (Speed to Lead
// and bookings) on top of their own and the team view. Keyed like CSR_SETTERS.
export const CSR_MANAGES: Record<string, string[]> = {
  cathy: ['alexis', 'maddie'],
};

// Setters who can log more than one break a day through Viktor (/api/shifts), e.g. Cathy,
// who has lots of meetings. Each break she reports is added to the day's list rather than
// replacing it. Everyone else keeps one break a day.
export const MULTI_BREAK_SETTERS: string[] = ['cathy'];

// Setters whose Google Calendar meetings are read (see google-apps-script/calendar-busy.gs,
// whose SETTERS list must match). Every setter has a Schedule page on the CSR Dashboard;
// only these see meetings on it.
export const CALENDAR_SETTERS: string[] = ['cathy'];

// Setters left out of the TEAM Speed to Lead rate. Their own dashboard still shows their
// figure; only the team's overall rate (CSR Team view and home card) leaves out the leads
// they were responsible for. Cathy manages the other setters, so the team rate is theirs.
export const TEAM_SPEED_EXCLUDES: string[] = ['cathy'];
export const TEAM_SPEED_EXCLUDED_NAMES = TEAM_SPEED_EXCLUDES.map(k => k.charAt(0).toUpperCase() + k.slice(1)).join(' and ');

// Setters whose Speed to Lead is NOT tracked (lowercased first name). Their assigned
// clients drop out of the measure, their shifts don't appear on the Shifts tab, and leads
// they'd be responsible for while covering aren't counted. Bookings KPIs are unaffected.
export const UNTRACKED_SETTERS: string[] = [];
export const isTrackedSetter = (key: string | null | undefined): boolean =>
  !!key && !UNTRACKED_SETTERS.includes(key.toLowerCase());

// Which clients Speed to Lead is measured for: B2C clients with a dedicated setter.
// Self-booking clients (no csr_key) book themselves, so a phone-response KPI doesn't
// apply. Before migration 0019 has run nobody has a csr_key yet — in that case keep
// every B2C client rather than silently measuring none.
export function setterClients<T extends { segment?: 'b2c' | 'b2b'; csr_key?: string | null }>(clients: T[]): T[] {
  const b2c = clients.filter(c => c.segment !== 'b2b');
  const assigned = b2c.filter(c => !!c.csr_key);
  if (assigned.length === 0) return b2c;
  // Clients whose setter isn't tracked for Speed to Lead aren't measured either.
  return assigned.filter(c => isTrackedSetter(c.csr_key));
}
