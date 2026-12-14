/**
 * UNCAHP dashboard: setters' busy times (Speed to Lead meetings).
 *
 * Publishes the BUSY times in setters' Google Calendars as JSON, so the dashboard can leave
 * out leads that arrive while a setter is in a meeting (the same as a break).
 *
 * It reads free/busy only: start and end times. No titles, notes or guests ever leave
 * Google. Inside uncahp.com, colleagues can see each other's free/busy by default, so it
 * runs as YOU and the setters don't need to do anything. Free/busy already leaves out
 * invitations the setter declined and events marked "Free".
 *
 * ── Setup ────────────────────────────────────────────────────────────────────────────
 *  1. script.google.com → New project → paste this file over the default Code.gs.
 *  2. Left sidebar: Services (+) → "Google Calendar API" → Add.
 *  3. Fill in TOKEN below with a long random string.
 *  4. Run the "test" function once (top bar: pick "test" → Run). Authorise when asked:
 *     Google warns the app is unverified; "Advanced" → "Go to … (unsafe)" is expected for
 *     your own script. The log should list some of Cathy's busy times for this week.
 *  5. Deploy → New deployment → type "Web app":
 *        Execute as:     Me
 *        Who has access: Anyone
 *     ("Anyone" means anyone with the URL can REACH it; the token is what guards it.)
 *  6. Copy the /exec URL → dashboard env var CALENDAR_BUSY_URL.
 *     Copy TOKEN                → dashboard env var CALENDAR_BUSY_TOKEN.
 *
 * Re-deploy after editing: Deploy → Manage deployments → edit → Version: New version.
 * (Editing the code alone does NOT update the live /exec URL.)
 *
 *   GET <exec url>?token=…&from=2026-12-01&to=2026-12-31
 *   → { "ok": true, "busy": { "cathy": [{ "start": "2026-12-01T11:00:00Z", "end": "…" }] },
 *       "errors": [] }
 */

// Setters whose meetings count, keyed like the dashboard (lowercased first name).
// Must match CALENDAR_SETTERS in the dashboard (src/lib/csrConstants.ts).
var SETTERS = {
  cathy: 'cathy@uncahp.com',
};

// Shared secret: must match CALENDAR_BUSY_TOKEN in Vercel. Replace this.
var TOKEN = 'PUT-A-LONG-RANDOM-STRING-HERE';

// The free/busy API answers for a limited span at a time, so long ranges are asked for in
// 30-day pieces. Ranges over a year are refused.
var CHUNK_DAYS = 30;
var MAX_DAYS = 400;

function doGet(e) {
  var p = (e && e.parameter) || {};
  if (TOKEN.indexOf('PUT-A-') === 0 || p.token !== TOKEN) return json_({ ok: false, error: 'unauthorized' });
  var day = /^\d{4}-\d{2}-\d{2}$/;
  if (!day.test(p.from || '') || !day.test(p.to || '')) return json_({ ok: false, error: 'from and to must be YYYY-MM-DD' });
  // A day either side, so meetings near midnight London time are covered.
  var from = new Date(Date.parse(p.from + 'T00:00:00Z') - 86400000);
  var to = new Date(Date.parse(p.to + 'T23:59:59Z') + 86400000);
  if (!(to > from) || (to - from) / 86400000 > MAX_DAYS) return json_({ ok: false, error: 'range must be 1–' + MAX_DAYS + ' days' });
  return json_(busyBetween_(from, to));
}

function busyBetween_(from, to) {
  var keys = Object.keys(SETTERS);
  var busy = {}, errors = [];
  keys.forEach(function (k) { busy[k] = []; });
  for (var s = from.getTime(); s < to.getTime(); s += CHUNK_DAYS * 86400000) {
    var e = Math.min(s + CHUNK_DAYS * 86400000, to.getTime());
    var res = Calendar.Freebusy.query({
      timeMin: new Date(s).toISOString(),
      timeMax: new Date(e).toISOString(),
      items: keys.map(function (k) { return { id: SETTERS[k] }; }),
    });
    keys.forEach(function (k) {
      var cal = res.calendars && res.calendars[SETTERS[k]];
      if (!cal) { errors.push(k + ': no answer'); return; }
      (cal.errors || []).forEach(function (er) { errors.push(k + ': ' + er.reason); });
      (cal.busy || []).forEach(function (b) { busy[k].push({ start: b.start, end: b.end }); });
    });
  }
  return { ok: true, busy: busy, errors: errors };
}

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// Run from the editor to authorise and check it works: logs this week's busy times.
function test() {
  var now = new Date();
  Logger.log(JSON.stringify(busyBetween_(new Date(now.getTime() - 3 * 86400000), new Date(now.getTime() + 4 * 86400000)), null, 2));
}
