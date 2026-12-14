import { supabaseAdmin } from '@/lib/supabase';
import { MULTI_BREAK_SETTERS } from '@/lib/csrConstants';

// Shift intake for Viktor (the third-party Slack CSR bot). After the morning Start of Day
// check-in it POSTs each setter's hours here; we upsert into csr_shifts. This sits in
// front of the DB deliberately — Viktor gets a revocable secret scoped to this one
// endpoint, not a Supabase key — and it tolerates the loose time formats setters type.
//
//   POST /api/shifts
//   Authorization: Bearer <SHIFTS_API_SECRET>
//   Body: one row or an array of rows —
//     { "date": "2026-09-24", "csr_name": "Cathy", "shift_start": "8:00", "shift_end": "18:00" }
//     { "date": "2026-09-28", "csr_name": "Alexis", "off": true }
//     { "date": "2026-10-26", "csr_name": "Maddie", "shift_start": "9", "shift_end": "6",
//       "breaks": [{ "start": "1", "end": "2pm" }] }
//     { "date": "2026-11-19", "csr_name": "Maddie", "breaks": [{ "start": "2", "end": "3" }] }
//       ↑ breaks only (a lunch reported mid-day): updates that day's stored shift
//
// Setters take one break a day, so "breaks" holds at most one; a second is rejected.
// The exception is MULTI_BREAK_SETTERS (Cathy, for her meetings): she can send several,
// and a breaks-only row from her ADDS its breaks to the ones already stored that day
// (send [] to clear them). Her Google Calendar meetings are also counted automatically
// (see lib/calendarBusy.ts), so she only needs to report ones that aren't in it.
// "breaks" (lunch etc.) is optional: leads arriving while the account's setter is on a
// break aren't measured for Speed to Lead. Leave it out to keep the breaks already stored
// for that day; send [] to clear them. Break times parse like shift times.
//
// Times are London local. Accepted forms: "8", "8:30", "8.30", "08:30", "6pm", "6:30pm".
// An end with no am/pm is the first such time after the start ("8-6" ⇒ 08:00–18:00,
// "10:30-11:30" ⇒ 10:30–11:30), and a start hour of 1–6 with no am/pm is afternoon
// ("1-7pm" ⇒ 13:00–19:00 — nobody starts at 1am).

export const dynamic = 'force-dynamic';

type Row = { date: string; csr_name: string; shift_start?: string | null; shift_end?: string | null; off?: boolean; breaks?: unknown };

// after: the start time when parsing an end time. An end with no am/pm is read as the first
// time after that start ("8-6" ⇒ 18:00, "2-3" lunch ⇒ 15:00, "10:30-11:30" ⇒ 11:30). It used
// to be pushed into the afternoon whenever the hour was ≤ 12, which turned a 10:30–11:30
// break into 10:30–23:30 and took a whole afternoon out of Speed to Lead.
function parseTime(raw: unknown, after?: string | null): string | null {
  if (raw == null) return null;
  const s = String(raw).trim().toLowerCase();
  if (!s) return null;
  const m = s.match(/^(\d{1,2})(?:[:.](\d{2}))?\s*(am|pm)?$/);
  if (!m) return null;
  let h = Number(m[1]);
  const min = Number(m[2] ?? '0');
  const ap = m[3];
  if (h > 23 || min > 59) return null;
  const fmt = (hh: number) => `${String(hh).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
  if (ap === 'pm' && h < 12) h += 12;
  else if (ap === 'am' && h === 12) h = 0;
  else if (!ap && after !== undefined) {
    if (after && fmt(h) <= after && h < 12) h += 12;
  } else if (!ap && h >= 1 && h <= 6) h += 12;   // a start of 1–6 is afternoon: nobody starts at 1am
  return fmt(h);
}

function parseRow(r: unknown): { row: Record<string, unknown> } | { error: string } {
  if (!r || typeof r !== 'object') return { error: 'row must be an object' };
  const x = r as Row;
  const date = String(x.date ?? '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return { error: `bad date "${x.date}" (want YYYY-MM-DD)` };
  const csr_name = String(x.csr_name ?? '').trim();
  if (!csr_name) return { error: 'csr_name is required' };
  const csr_key = csr_name.split(/\s+/)[0].toLowerCase();

  const off = x.off === true || /^(not in|off)$/i.test(String(x.shift_start ?? '').trim());
  // A lunch reported mid-day ("my lunch is 2-3") comes as breaks only, with no hours: it
  // updates the breaks on the day's shift that's already stored.
  const breaksOnly = !off && x.breaks !== undefined && x.shift_start == null && x.shift_end == null;
  let shift_start: string | null = null, shift_end: string | null = null;
  if (!off && !breaksOnly) {
    shift_start = parseTime(x.shift_start);
    shift_end = parseTime(x.shift_end, shift_start);
    if (!shift_start || !shift_end) return { error: `bad times "${x.shift_start}"–"${x.shift_end}" for ${csr_name} on ${date}` };
    if (shift_end <= shift_start) return { error: `shift ends before it starts (${shift_start}–${shift_end}) for ${csr_name} on ${date}` };
  }
  const row: Record<string, unknown> = { shift_date: date, csr_key, csr_name, shift_start, shift_end, off, source: 'viktor', raw: x };
  if (x.breaks !== undefined) {
    if (!Array.isArray(x.breaks)) return { error: `breaks must be a list for ${csr_name} on ${date}` };
    if (x.breaks.length > 1 && !MULTI_BREAK_SETTERS.includes(csr_key)) return { error: `only one break a day: got ${x.breaks.length} for ${csr_name} on ${date}` };
    const breaks: { start: string; end: string }[] = [];
    for (const b of x.breaks as { start?: unknown; end?: unknown }[]) {
      const start = parseTime(b?.start), end = parseTime(b?.end, start);
      if (!start || !end || end <= start) return { error: `bad break "${b?.start}"–"${b?.end}" for ${csr_name} on ${date}` };
      breaks.push({ start, end });
    }
    row.breaks = off ? [] : breaks;
  }
  if (breaksOnly) return { row: { shift_date: date, csr_key, breaks: row.breaks, breaksOnly: true } };
  return { row };
}

export async function POST(req: Request) {
  const secret = process.env.SHIFTS_API_SECRET;
  if (!secret) return Response.json({ ok: false, error: 'SHIFTS_API_SECRET not configured' }, { status: 503 });
  if (req.headers.get('authorization') !== `Bearer ${secret}`) {
    return Response.json({ ok: false, error: 'unauthorized' }, { status: 401 });
  }

  let body: unknown;
  try { body = await req.json(); } catch { return Response.json({ ok: false, error: 'body must be JSON' }, { status: 400 }); }
  const items = Array.isArray(body) ? body : [body];
  if (items.length === 0 || items.length > 500) return Response.json({ ok: false, error: 'send 1–500 rows' }, { status: 400 });

  const rows: Record<string, unknown>[] = [];
  const errors: string[] = [];
  items.forEach((it, i) => {
    const p = parseRow(it);
    if ('error' in p) errors.push(`row ${i}: ${p.error}`); else rows.push(p.row);
  });
  if (rows.length === 0) return Response.json({ ok: false, error: 'no valid rows', errors }, { status: 400 });

  // Breaks-only rows update the day's stored shift; they can't create one (no hours).
  let missing = 0;
  for (const r of rows.filter(r => r.breaksOnly)) {
    let breaks = r.breaks as { start: string; end: string }[];
    if (MULTI_BREAK_SETTERS.includes(r.csr_key as string) && breaks.length > 0) {
      const { data: cur, error: e1 } = await supabaseAdmin.from('csr_shifts').select('breaks')
        .eq('csr_key', r.csr_key as string).eq('shift_date', r.shift_date as string).maybeSingle();
      if (e1) return Response.json({ ok: false, error: e1.message }, { status: 500 });
      const stored = (Array.isArray(cur?.breaks) ? cur.breaks : []) as { start: string; end: string }[];
      const seen = new Set<string>();
      breaks = [...stored, ...breaks]
        .filter(b => { const k = `${b.start}-${b.end}`; if (seen.has(k)) return false; seen.add(k); return true; })
        .sort((a, b) => a.start.localeCompare(b.start));
    }
    const { data, error } = await supabaseAdmin.from('csr_shifts')
      .update({ breaks }).eq('csr_key', r.csr_key as string).eq('shift_date', r.shift_date as string).select('csr_key');
    if (error) return Response.json({ ok: false, error: error.message }, { status: 500 });
    if (!data?.length) {
      missing++;
      errors.push(`no shift stored for ${r.csr_key} on ${r.shift_date} yet: send the day's hours with the breaks`);
    }
  }
  const full = rows.filter(r => !r.breaksOnly);

  // Rows with and without "breaks" go separately, so a row that leaves breaks out keeps
  // the ones already stored rather than having them blanked.
  for (const batch of [full.filter(r => 'breaks' in r), full.filter(r => !('breaks' in r))]) {
    if (batch.length === 0) continue;
    const { error } = await supabaseAdmin.from('csr_shifts').upsert(batch, { onConflict: 'csr_key,shift_date' });
    if (error) return Response.json({ ok: false, error: error.message }, { status: 500 });
  }

  return Response.json({ ok: true, written: rows.length - missing, rejected: errors.length, errors });
}
