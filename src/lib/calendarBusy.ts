import type { DateRange } from './queries';

// Setters' meetings, read from their Google Calendar's free/busy, so a lead that arrives
// while a setter is in a meeting isn't measured for Speed to Lead (the same as a break).
//
// The busy times come from a small Apps Script that runs under an uncahp.com account
// (google-apps-script/calendar-busy.gs; its header has the setup). Env vars:
//   CALENDAR_BUSY_URL    the script's /exec URL
//   CALENDAR_BUSY_TOKEN  its shared secret
// Without them nothing changes: setters' breaks work as before. Which setters are read is
// set in the script (SETTERS).
//
// Free/busy is only start and end times: no titles or guests. It already leaves out
// invitations the setter declined and events marked "Free". Busy stretches of 12 hours or
// more (an all-day event set to Busy, e.g. out of office) are ignored: a day off is
// handled by the shift check-in, not by taking every lead out.

export type Busy = { date: string; start: string; end: string }; // London day, HH:MM

const TTL_MS = 10 * 60_000;
const LONGEST_MEETING_MS = 12 * 3_600_000;
const cache = new Map<string, { at: number; busy: Map<string, Busy[]> }>();
const inflight = new Map<string, Promise<Map<string, Busy[]>>>(); // one fetch per range at a time

const londonDate = (d: Date): string => {
  const p = d.toLocaleDateString('en-GB', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).split('/');
  return `${p[2]}-${p[1]}-${p[0]}`;
};
const londonClock = (d: Date): string =>
  d.toLocaleTimeString('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hour12: false });

// One busy stretch as London-day blocks, split at midnight.
function toBlocks(startIso: string, endIso: string): Busy[] {
  const s = new Date(startIso), e = new Date(endIso);
  if (!(e > s) || e.getTime() - s.getTime() >= LONGEST_MEETING_MS) return [];
  const sd = londonDate(s), ed = londonDate(e);
  if (sd === ed) return [{ date: sd, start: londonClock(s), end: londonClock(e) }];
  return [{ date: sd, start: londonClock(s), end: '24:00' }, { date: ed, start: '00:00', end: londonClock(e) }];
}

// Busy blocks by setter key for the range. If the script can't be reached, the error is
// logged and the last copy for that range (if any) is used, so a Google hiccup never
// breaks the dashboard; at worst meetings aren't taken out for a few minutes.
// Env values pasted with the usual extras still work: surrounding spaces, quotes or
// backticks, a leading "NAME=", a query string / trailing slash on the URL, or the
// browser's "/u/1/" account picker in it.
const cleanEnv = (v: string | undefined, name: string): string | undefined => {
  let s = (v ?? '').trim();
  if (s.startsWith(`${name}=`)) s = s.slice(name.length + 1).trim();
  s = s.replace(/^[`'"<\s]+|[`'">\s]+$/g, '');
  return s || undefined;
};
const cleanUrl = (v: string | undefined): string | undefined => {
  const s = cleanEnv(v, 'CALENDAR_BUSY_URL');
  // "/u/1/" is the account picker Google adds when the URL is copied from a browser signed
  // in to more than one Google account; the server calls signed out, where it's a 404.
  return s?.split(/[?#]/)[0].replace(/\/+$/, '').replace(/\/macros\/u\/\d+\//, '/macros/');
};
// The URL for logs: enough to compare with the deployment, never the token.
const showUrl = (u: string) => {
  const m = u.match(/^https:\/\/script\.google\.com\/macros\/s\/([^/]+)\/(\w+)$/);
  return m ? `script.google.com/macros/s/${m[1].slice(0, 8)}…${m[1].slice(-6)}/${m[2]} (id ${m[1].length} chars)` : `"${u.slice(0, 60)}" (${u.length} chars, not a script.google.com /macros/s/<id>/exec address)`;
};

export async function getCalendarBusy(range: DateRange): Promise<Map<string, Busy[]>> {
  const url = cleanUrl(process.env.CALENDAR_BUSY_URL), token = cleanEnv(process.env.CALENDAR_BUSY_TOKEN, 'CALENDAR_BUSY_TOKEN');
  if (!url || !token) return new Map();
  const key = `${range.since}|${range.until}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.busy;
  let p = inflight.get(key);
  if (!p) {
    p = fetchBusy(url, token, range, hit?.busy).finally(() => inflight.delete(key));
    inflight.set(key, p);
  }
  return p;
}

async function fetchBusy(url: string, token: string, range: DateRange, stale?: Map<string, Busy[]>): Promise<Map<string, Busy[]>> {
  const key = `${range.since}|${range.until}`;
  try {
    const q = new URLSearchParams({ token, from: range.since, to: range.until });
    const res = await fetch(`${url}?${q}`, { cache: 'no-store', redirect: 'follow', signal: AbortSignal.timeout(15_000) });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${showUrl(url)}`);
    const body = await res.json() as { ok?: boolean; error?: string; errors?: string[]; busy?: Record<string, { start: string; end: string }[]> };
    if (!body.ok || !body.busy) throw new Error(body.error ?? 'no busy times in the answer');
    if (body.errors?.length) console.warn(`[calendar] ${body.errors.join('; ')}`);
    const busy = new Map<string, Busy[]>();
    for (const [csr, list] of Object.entries(body.busy)) {
      busy.set(csr, list.flatMap(b => toBlocks(b.start, b.end)).filter(b => b.date >= range.since && b.date <= range.until));
    }
    if (cache.size > 50) cache.clear();
    cache.set(key, { at: Date.now(), busy });
    return busy;
  } catch (err) {
    console.warn(`[calendar] busy times unavailable: ${(err as Error).message}${stale ? ' (using the last copy)' : ''}`);
    return stale ?? new Map();
  }
}
