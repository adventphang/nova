// cron.mjs: five-field cron expressions as the job manifest writes them (crons.json), read in the machine's own time
// zone.
//
// The host uses it to say which runs fell inside an outage, and its schedule (ops/clock/schedule.mjs) to find
// each job's slots.
//
// Exports:
//   parseCron(expr)                       -> { matches(date) } or throws on an expression it cannot read
//   slotsBetween(expr, fromMs, toMs)      -> how many slots fall after fromMs and at or before toMs
//   slotTimes(expr, fromMs, toMs, limit)  -> those slots' times, oldest first (the newest `limit` of them)
//   nextSlot(expr, afterMs, maxDays)      -> the first slot after afterMs within maxDays, or null
//   missedRuns(manifest, fromMs, toMs, o) -> [{ name, count }] for the enabled jobs with a slot in the gap, in
//                                            manifest order; o.maxDays bounds the gap looked at (default 14)
//
// Fields: minute hour day-of-month month day-of-week. Each is `*`, a number, a range `a-b`, a step `*/n` or `a-b/n`,
// or a comma list of those. Day-of-week runs 0-7 with both 0 and 7 as Sunday. When both day fields are restricted a
// slot matches either, as in every cron. No names (MON, JAN) and no `@daily` shorthands: the manifest uses none.
//
// Node built-ins only. British English in prose; American English in identifiers.

const FIELDS = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day-of-month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'day-of-week', min: 0, max: 7 },
];

function parseField(text, { name, min, max }) {
  const set = new Set();
  for (const part of text.split(',')) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    if (!m) throw new Error(`cron ${name} field "${text}" is not readable`);
    const step = m[4] === undefined ? 1 : Number(m[4]);
    let lo = min;
    let hi = max;
    if (m[1] !== '*') {
      lo = Number(m[2]);
      hi = m[3] === undefined ? (m[4] === undefined ? lo : max) : Number(m[3]);
    }
    if (!(step >= 1) || lo < min || hi > max || lo > hi) throw new Error(`cron ${name} field "${text}" is out of range`);
    for (let v = lo; v <= hi; v += step) set.add(v);
  }
  return set;
}

export function parseCron(expr) {
  const parts = String(expr || '').trim().split(/\s+/);
  if (parts.length !== 5) throw new Error(`cron "${expr}" does not have five fields`);
  const [minute, hour, dom, month, dowRaw] = parts.map((p, i) => parseField(p, FIELDS[i]));
  const dow = new Set([...dowRaw].map((d) => (d === 7 ? 0 : d)));
  const domAny = parts[2] === '*';
  const dowAny = parts[4] === '*';
  return {
    matches(d) {
      if (!minute.has(d.getMinutes()) || !hour.has(d.getHours()) || !month.has(d.getMonth() + 1)) return false;
      const domHit = dom.has(d.getDate());
      const dowHit = dow.has(d.getDay());
      if (domAny && dowAny) return true;
      if (domAny) return dowHit;
      if (dowAny) return domHit;
      return domHit || dowHit;
    },
  };
}

const MINUTE = 60 * 1000;

// Minute starts after fromMs and at or before toMs, in local time.
function* minutes(fromMs, toMs) {
  const d = new Date(fromMs);
  d.setSeconds(0, 0);
  if (d.getTime() <= fromMs) d.setTime(d.getTime() + MINUTE);
  // Stepping by setMinutes keeps local wall-clock minutes right across a daylight-saving change.
  for (; d.getTime() <= toMs; d.setMinutes(d.getMinutes() + 1)) yield d;
}

export function slotsBetween(expr, fromMs, toMs) {
  const c = typeof expr === 'string' ? parseCron(expr) : expr;
  let n = 0;
  for (const d of minutes(fromMs, toMs)) if (c.matches(d)) n++;
  return n;
}

// The slot times after fromMs and at or before toMs, oldest first, at most `limit` of them (the newest kept).
export function slotTimes(expr, fromMs, toMs, limit = 100000) {
  const c = typeof expr === 'string' ? parseCron(expr) : expr;
  const out = [];
  for (const d of minutes(fromMs, toMs)) {
    if (!c.matches(d)) continue;
    out.push(d.getTime());
    if (out.length > limit) out.shift();
  }
  return out;
}

// The first slot after afterMs, looking at most maxDays ahead; null when none falls in that time.
export function nextSlot(expr, afterMs, maxDays = 8) {
  const c = typeof expr === 'string' ? parseCron(expr) : expr;
  for (const d of minutes(afterMs, afterMs + maxDays * 24 * 60 * MINUTE)) if (c.matches(d)) return d.getTime();
  return null;
}

export function missedRuns(manifest, fromMs, toMs, { maxDays = 14 } = {}) {
  if (!(Number.isFinite(fromMs) && Number.isFinite(toMs)) || toMs <= fromMs) return [];
  const from = Math.max(fromMs, toMs - maxDays * 24 * 60 * MINUTE);
  const jobs = manifest && Array.isArray(manifest.jobs) ? manifest.jobs : [];
  const parsed = [];
  for (const j of jobs) {
    if (!j || j.enabled !== true || typeof j.name !== 'string' || typeof j.cron !== 'string') continue;
    try { parsed.push({ name: j.name, cron: parseCron(j.cron), count: 0 }); } catch { /* an unreadable line is not counted */ }
  }
  for (const d of minutes(from, toMs)) for (const p of parsed) if (p.cron.matches(d)) p.count++;
  return parsed.filter((p) => p.count > 0).map(({ name, count }) => ({ name, count }));
}
