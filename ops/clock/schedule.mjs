// schedule.mjs: the host's schedule: what the job manifest, the one-shot file and the job config say, and which slots
// are due, missed or caught up.
//
// Three files, and the host reads each of them again on every tick, so an edit takes effect within a minute with no
// restart and no registration:
//   crons.json               the job manifest. Each job: { name, enabled, cron, prompt, catch_up?, recurring? }
//   ops/clock/oneshots.json  one-shot reminders, which must survive a restart:
//                            { oneshots: [{ name, at, prompt, catch_up? }] }; at is a time with its offset
//                            ("2026-11-03T09:17:00+01:00"), and each fires once
//   ops/clock/config.json    the job config: { jobs: { <job>: { runMaxMinutes } } }. Only runMaxMinutes is read, within
//                            its bounds; any other key is ignored and told once, so no value in it can name a module, a
//                            command, an address or a scope
// An edit that does not read cleanly is rejected whole: the host keeps the last one that did (from disk too, across a
// host restart), and the digest gets one line naming the problems by code (and the job by name when the name itself
// is clean), never the file's text. A good edit after it is taken at once. A crons.json that cannot be read at all
// (missing, or held by a checkout or an editor mid-save) is rejected the same way, never taken as a manifest with no
// jobs, and told only once it has stayed unreadable for two ticks in a row, so a checkout or a save in flight tells
// nothing; a missing one-shot file or job config is legitimate, and means none and every default.
//
// A job's rules:
//   name      lower case letters, digits and hyphens, at most 64, unique
//   enabled   true or false; a disabled job is never fired, and only its name is checked
//   cron      five-field cron in the machine's local time (cron.mjs)
//   prompt    leads with `[nova-job:<name>]`, which the turn classifier takes as cron, never as the owner; at most
//             32,000 characters. A one-shot's leads with `[nova-oneshot:<name>]`
//   catch_up  `skip` or `once-within:<n>m|h|d` (a window of 1 minute to 14 days); defaultCatchUp when absent
//   recurring false for a job that fires once only
// Every enabled job in the manifest is the host's: it wakes the session with the job's prompt. The CronCreate guard
// (.claude/hooks/cron-guard.mjs) refuses a recurring in-session cron for one, so no job runs twice.
//
// When a slot is due (planJob(), a pure function of the job's state, the job, the time and the config):
//   - a slot no more than onTimeGraceMinutes old fires; older slots that fell in the same gap are missed: skipped
//     under `skip`, covered by that one run under `once-within`
//   - with every slot older than that, `once-within:W` fires once for the newest when it is no older than W; `skip`,
//     or a newest slot older than W, fires nothing, and the slots are reported as missed
//   - a job whose last run is still going (run: from the wake until the turn ends after it, a live busy marker
//     job-<name>, or runMaxMinutes) fires nothing: its due slots are skipped, never stacked
//   - nothing is decided while the host cannot wake the session (it is not up, or a restart is under way): the slots
//     wait, and the rules above judge them when it is back. So one gap is one decision, and no slot fires twice
//   - a job seen for the first time starts from now: a new job fires at its next slot, and none of its past slots
// What the host decided is in its log (slot-fired, slots-missed, slots-skipped-running, oneshot-fired, oneshot-missed),
// and the log is the ledger: a lost or rewritten host-state.json neither fires a slot or a one-shot again nor loses
// the place.
//
// Exports: NAME, parseCatchUp(v), hashOf(text), readManifest(text, sc), readOneshots(text, sc), readJobConfig(text),
// freshSchedule(), sanitizeSchedule(raw, now, ledger), scheduleLedger(logText), planJob(st, job, now, o),
// planOneshot(item, fired, now, o), runEnded(run, obs, now, markerLive), wakeText(w), digestLine(kind, p), PROBLEMS,
// RUN_MAX.
//
// Node built-ins only, and Nova's ops modules. British English in prose and logs; American English in identifiers.

import { createHash } from 'node:crypto';
import { parseCron, slotTimes } from './cron.mjs';

export const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const MAX_PROMPT = 32000;
const MAX_WINDOW = 14 * DAY;
const WITHIN = /^once-within:(\d{1,5})(m|h|d)$/;
const UNIT = { m: MIN, h: 60 * MIN, d: DAY };

// Why an edit was rejected: a closed list, so a digest line carries codes, never the file's text.
export const PROBLEMS = Object.freeze(['not-json', 'no-jobs', 'not-an-object', 'bad-name', 'duplicate-name', 'bad-enabled',
  'bad-cron', 'prompt-lead', 'prompt-too-long', 'bad-catch-up', 'bad-recurring', 'bad-at', 'no-oneshots', 'bad-jobs',
  'unreadable']);

export function parseCatchUp(v) {
  if (v === 'skip') return { rule: 'skip', withinMs: 0 };
  const m = WITHIN.exec(typeof v === 'string' ? v : '');
  if (!m) return null;
  const ms = Number(m[1]) * UNIT[m[2]];
  return ms >= MIN && ms <= MAX_WINDOW ? { rule: v, withinMs: ms } : null;
}

export const hashOf = (text) => createHash('sha256').update(String(text)).digest('hex').slice(0, 16);

const problem = (name, index, code) => ({ name: typeof name === 'string' && NAME.test(name) ? name : null, index, code });

// ---------------------------------------------------------------------------
// The three files
// ---------------------------------------------------------------------------

// The manifest: { ok, jobs: [{ name, cron, cronObj, prompt, catchUp, recurring }], problems }. jobs holds the
// enabled jobs only. sc is the host config's schedule block. text null (the file could not be read) is rejected.
export function readManifest(text, sc) {
  if (text === null) return { ok: false, jobs: [], problems: [problem(null, null, 'unreadable')] };
  let j;
  try { j = JSON.parse(text); } catch { return { ok: false, jobs: [], problems: [problem(null, null, 'not-json')] }; }
  if (!j || typeof j !== 'object' || !Array.isArray(j.jobs)) return { ok: false, jobs: [], problems: [problem(null, null, 'no-jobs')] };
  const problems = [];
  const seen = new Set();
  const jobs = [];
  j.jobs.forEach((job, i) => {
    if (!job || typeof job !== 'object' || Array.isArray(job)) { problems.push(problem(null, i, 'not-an-object')); return; }
    const { name } = job;
    if (typeof name !== 'string' || !NAME.test(name)) { problems.push(problem(null, i, 'bad-name')); return; }
    if (seen.has(name)) { problems.push(problem(name, i, 'duplicate-name')); return; }
    seen.add(name);
    if (typeof job.enabled !== 'boolean') { problems.push(problem(name, i, 'bad-enabled')); return; }
    if (!job.enabled) return;
    let cronObj = null;
    try { cronObj = parseCron(job.cron); } catch { problems.push(problem(name, i, 'bad-cron')); }
    if (typeof job.prompt !== 'string' || !job.prompt.startsWith(`[nova-job:${name}]`)) problems.push(problem(name, i, 'prompt-lead'));
    else if (job.prompt.length > MAX_PROMPT) problems.push(problem(name, i, 'prompt-too-long'));
    const catchUp = parseCatchUp(job.catch_up === undefined ? sc.defaultCatchUp : job.catch_up);
    if (!catchUp) problems.push(problem(name, i, 'bad-catch-up'));
    if (job.recurring !== undefined && typeof job.recurring !== 'boolean') problems.push(problem(name, i, 'bad-recurring'));
    if (cronObj && catchUp && typeof job.prompt === 'string') {
      jobs.push({ name, cron: job.cron, cronObj, prompt: job.prompt, catchUp, recurring: job.recurring !== false });
    }
  });
  return problems.length ? { ok: false, jobs: [], problems } : { ok: true, jobs, problems: [] };
}

// The one-shot file: { ok, items: [{ name, at, prompt, catchUp }], problems }. A missing file is no one-shots.
export function readOneshots(text, sc) {
  if (text === null) return { ok: true, items: [], problems: [] };
  let j;
  try { j = JSON.parse(text); } catch { return { ok: false, items: [], problems: [problem(null, null, 'not-json')] }; }
  if (!j || typeof j !== 'object' || !Array.isArray(j.oneshots)) return { ok: false, items: [], problems: [problem(null, null, 'no-oneshots')] };
  const problems = [];
  const seen = new Set();
  const items = [];
  j.oneshots.forEach((o, i) => {
    if (!o || typeof o !== 'object' || Array.isArray(o)) { problems.push(problem(null, i, 'not-an-object')); return; }
    if (typeof o.name !== 'string' || !NAME.test(o.name)) { problems.push(problem(null, i, 'bad-name')); return; }
    if (seen.has(o.name)) { problems.push(problem(o.name, i, 'duplicate-name')); return; }
    seen.add(o.name);
    const at = typeof o.at === 'string' && /(?:Z|[+-]\d{2}:\d{2})$/.test(o.at) ? Date.parse(o.at) : NaN;
    if (!Number.isFinite(at)) problems.push(problem(o.name, i, 'bad-at'));
    if (typeof o.prompt !== 'string' || !o.prompt.startsWith(`[nova-oneshot:${o.name}]`)) problems.push(problem(o.name, i, 'prompt-lead'));
    else if (o.prompt.length > MAX_PROMPT) problems.push(problem(o.name, i, 'prompt-too-long'));
    const catchUp = parseCatchUp(o.catch_up === undefined ? sc.oneshotCatchUp : o.catch_up);
    if (!catchUp) problems.push(problem(o.name, i, 'bad-catch-up'));
    if (Number.isFinite(at) && catchUp && typeof o.prompt === 'string') items.push({ name: o.name, at, prompt: o.prompt, catchUp });
  });
  return problems.length ? { ok: false, items: [], problems } : { ok: true, items, problems: [] };
}

// The job config: the per-job run bound, and nothing else. Returns { ok, jobs: { <job>: { runMaxMinutes } }, ignored,
// problems }. A missing file is every default. A file that does not read is rejected whole (ok false), like the
// manifest. Any other key, at the top or in a job, is ignored and named in `ignored` (told once), never read.
export const RUN_MAX = { min: 1, max: 240 };
const keyName = (k) => (/^[A-Za-z_][A-Za-z0-9_-]{0,39}$/.test(k) ? k : '(key)');
export function readJobConfig(text) {
  if (text === null) return { ok: true, jobs: {}, ignored: [], problems: [] };
  let j;
  try { j = JSON.parse(text); } catch { return { ok: false, jobs: {}, ignored: [], problems: [problem(null, null, 'not-json')] }; }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return { ok: false, jobs: {}, ignored: [], problems: [problem(null, null, 'not-an-object')] };
  const ignored = Object.keys(j).filter((k) => k !== 'jobs' && k !== '_comment').map(keyName);
  const problems = [];
  const jobs = {};
  const jb = j.jobs === undefined ? {} : j.jobs;
  if (!jb || typeof jb !== 'object' || Array.isArray(jb)) problems.push(problem(null, null, 'bad-jobs'));
  else {
    for (const [name, vals] of Object.entries(jb)) {
      if (!NAME.test(name) || !vals || typeof vals !== 'object') { ignored.push('(job)'); continue; }
      for (const k of Object.keys(vals)) if (k !== 'runMaxMinutes') ignored.push(`${name}.${keyName(k)}`);
      if (vals.runMaxMinutes !== undefined) {
        const v = vals.runMaxMinutes;
        if (Number.isInteger(v) && v >= RUN_MAX.min && v <= RUN_MAX.max) jobs[name] = { runMaxMinutes: v };
        else problems.push({ name, index: null, code: 'out-of-range', key: 'runMaxMinutes' });
      }
    }
  }
  // A value out of bounds is the default, not a rejected file: the rest of the tuning still holds.
  return { ok: !problems.some((p) => p.code !== 'out-of-range'), jobs, ignored, problems };
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

// jobs:     { <name>: { seenThrough, lastFiredAt, lastSlot, firedOnce, run, retrySlot } }
//             run        { wakeAt, until, pid } while the job's last run counts as going
//             retrySlot  a slot whose wake could not be delivered, tried again on the next tick
// oneshots: { '<name>@<at>': { decidedAt, outcome: 'fired' | 'missed' } }
// confirms: [{ kind, name, wakeAt, by, slot, catchUp }]: inbox wakes to an idle session, waiting for its stamp to move
//           (the fallback line is composed again from these, never kept as text)
// loaded:   { manifest, oneshots, config }: the hash of the version of each last taken in
// rejected: { manifest, oneshots, config }: the hash of the last edit of each that was rejected and told
// unreadable: { manifest, oneshots, config }: ticks in a row the file could not be read, 0 once it reads
// ignored:  the hash of the last set of ignored or defaulted job-config keys that was told
export function freshSchedule() {
  return { jobs: {}, oneshots: {}, confirms: [], loaded: { manifest: null, oneshots: null, config: null },
    rejected: { manifest: null, oneshots: null, config: null }, unreadable: { manifest: 0, oneshots: 0, config: 0 }, ignored: null };
}

// What the host log says the schedule decided: the newest decided slot of each job, the jobs that fired once, every
// one-shot decided. Torn lines are skipped.
export function scheduleLedger(logText) {
  const jobs = {};
  const once = new Set();
  const oneshots = new Map();
  for (const line of String(logText || '').split('\n')) {
    if (!line.includes('"slot-') && !line.includes('"slots-') && !line.includes('"oneshot-')) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (!r || r.source !== 'host') continue;
    if (typeof r.job !== 'string' && typeof r.key !== 'string') continue;
    if (['slot-fired', 'slots-missed', 'slots-skipped-running'].includes(r.event) && NAME.test(r.job)) {
      const t = Number(r.event === 'slot-fired' ? r.slot : r.through);
      if (Number.isFinite(t) && t > 0 && (jobs[r.job] === undefined || t > jobs[r.job])) jobs[r.job] = t;
      if (r.event === 'slot-fired' && r.once === true) once.add(r.job);
    }
    if ((r.event === 'oneshot-fired' || r.event === 'oneshot-missed') && typeof r.key === 'string') oneshots.set(r.key, r.event === 'oneshot-fired' ? 'fired' : 'missed');
  }
  return { jobs, once, oneshots };
}

const past = (v, now) => (Number.isFinite(v) && v > 0 && v <= now ? v : null);
// A schedule state read back from disk, made safe: times held to now, a run bounded by the longest run there can be,
// and the log's decisions applied over whatever the file says, so a rewritten file can neither replay a slot nor
// a one-shot. raw may be null.
export function sanitizeSchedule(raw, now, ledger = { jobs: {}, once: new Set(), oneshots: new Map() }) {
  const s = freshSchedule();
  const r = raw && typeof raw === 'object' ? raw : {};
  const jobs = r.jobs && typeof r.jobs === 'object' ? r.jobs : {};
  for (const [name, j] of Object.entries(jobs)) {
    if (!NAME.test(name) || !j || typeof j !== 'object') continue;
    const seen = past(j.seenThrough, now);
    if (seen === null) continue;
    const run = j.run && typeof j.run === 'object' && past(j.run.wakeAt, now) !== null && Number.isFinite(j.run.until) && Number.isInteger(j.run.pid)
      ? { wakeAt: j.run.wakeAt, until: Math.min(j.run.until, now + RUN_MAX.max * MIN), pid: j.run.pid } : null;
    s.jobs[name] = { seenThrough: seen, lastFiredAt: past(j.lastFiredAt, now), lastSlot: past(j.lastSlot, now), firedOnce: j.firedOnce === true, run,
      retrySlot: past(j.retrySlot, now) };
  }
  for (const [name, t] of Object.entries(ledger.jobs)) {
    const at = Math.min(t, now);
    if (!s.jobs[name]) s.jobs[name] = { seenThrough: at, lastFiredAt: null, lastSlot: null, firedOnce: false, run: null, retrySlot: null };
    else if (at > s.jobs[name].seenThrough) s.jobs[name].seenThrough = at;
  }
  for (const name of ledger.once) if (s.jobs[name]) s.jobs[name].firedOnce = true;
  const ones = r.oneshots && typeof r.oneshots === 'object' ? r.oneshots : {};
  for (const [key, o] of Object.entries(ones)) {
    if (!/^[a-z0-9-]{1,64}@\d{1,15}$/.test(key) || !o || typeof o !== 'object' || !['fired', 'missed'].includes(o.outcome)) continue;
    s.oneshots[key] = { decidedAt: past(o.decidedAt, now) ?? now, outcome: o.outcome };
  }
  for (const [key, outcome] of ledger.oneshots) if (!s.oneshots[key]) s.oneshots[key] = { decidedAt: now, outcome };
  const confirms = Array.isArray(r.confirms) ? r.confirms : [];
  for (const c of confirms.slice(0, 50)) {
    if (!c || typeof c !== 'object' || !['job', 'oneshot'].includes(c.kind) || !NAME.test(String(c.name))) continue;
    if (past(c.wakeAt, now) === null || !Number.isFinite(c.by) || past(c.slot, now) === null) continue;
    s.confirms.push({ kind: c.kind, name: c.name, wakeAt: c.wakeAt, by: Math.min(c.by, now + 60 * MIN), slot: c.slot, catchUp: c.catchUp === true });
  }
  const rej = r.rejected && typeof r.rejected === 'object' ? r.rejected : {};
  const got = r.loaded && typeof r.loaded === 'object' ? r.loaded : {};
  const hashLike = (v) => (typeof v === 'string' && /^([0-9a-f]{16}|none)$/.test(v) ? v : null);
  const gone = r.unreadable && typeof r.unreadable === 'object' ? r.unreadable : {};
  for (const k of ['manifest', 'oneshots', 'config']) {
    s.rejected[k] = hashLike(rej[k]);
    s.loaded[k] = hashLike(got[k]);
    s.unreadable[k] = Number.isInteger(gone[k]) && gone[k] > 0 ? Math.min(gone[k], 1000) : 0;
  }
  s.ignored = typeof r.ignored === 'string' && /^[0-9a-f]{16}$/.test(r.ignored) ? r.ignored : null;
  return s;
}

// ---------------------------------------------------------------------------
// Decisions
// ---------------------------------------------------------------------------

// One job, one tick, while the host can wake the session. st is the job's state (undefined for a job not seen before).
// o: { graceMs, maxDays, running } where running says whether its last run still counts as going.
// Returns { st, fire: { slot, catchUp } | null, missed: { count, caughtUp } | null, skippedRunning: n }.
export function planJob(st, job, now, o) {
  if (!st) return { st: { seenThrough: now, lastFiredAt: null, lastSlot: null, firedOnce: false, run: null, retrySlot: null }, fire: null, missed: null, skippedRunning: 0, isNew: true };
  const next = { ...st, seenThrough: now };
  if (!job.recurring && st.firedOnce) return { st: next, fire: null, missed: null, skippedRunning: 0 };
  const from = Math.max(st.seenThrough, now - o.maxDays * DAY);
  const slots = slotTimes(job.cronObj, from, now);
  if (!slots.length) return { st: next, fire: null, missed: null, skippedRunning: 0 };
  if (o.running) return { st: next, fire: null, missed: null, skippedRunning: slots.length };
  const latest = slots[slots.length - 1];
  const catchUp = job.catchUp.rule !== 'skip';
  if (now - latest <= o.graceMs) {
    return { st: next, fire: { slot: latest, catchUp: false }, missed: slots.length > 1 ? { count: slots.length - 1, caughtUp: catchUp } : null, skippedRunning: 0 };
  }
  if (catchUp && now - latest <= job.catchUp.withinMs) {
    return { st: next, fire: { slot: latest, catchUp: true }, missed: { count: slots.length, caughtUp: true }, skippedRunning: 0 };
  }
  return { st: next, fire: null, missed: { count: slots.length, caughtUp: false }, skippedRunning: 0 };
}

// One one-shot, one tick, while the host can wake the session: 'wait' (not yet due), 'fire' (on time or caught up), 'missed'
// (past its window), or 'done' (already decided).
export function planOneshot(item, decided, now, o) {
  const key = `${item.name}@${item.at}`;
  if (decided[key]) return { key, act: 'done' };
  if (item.at > now) return { key, act: 'wait' };
  const late = now - item.at;
  if (late <= o.graceMs) return { key, act: 'fire', catchUp: false };
  if (item.catchUp.rule !== 'skip' && late <= item.catchUp.withinMs) return { key, act: 'fire', catchUp: true };
  return { key, act: 'missed' };
}

// Whether a job's run is over: the session is another process, its turn has ended since the wake (its stamp idle,
// with its idle time after the wake), or it has run out its time. A live busy marker job-<name> keeps it going until
// its own end (busy.mjs bounds every marker).
export function runEnded(run, obs, now, markerLive) {
  if (!run) return 'none';
  if (!obs.entry || obs.entry.pid !== run.pid) return 'session-changed';
  if (markerLive) return null;
  const st = obs.stamp;
  if (st && st.state === 'idle' && Number.isFinite(st.since) && st.since > run.wakeAt) return 'turn-ended';
  if (now >= run.until) return 'timed-out';
  return null;
}

// ---------------------------------------------------------------------------
// The wake's words
// ---------------------------------------------------------------------------

const pad = (n) => String(n).padStart(2, '0');
const hhmm = (ms) => { const d = new Date(ms); return `${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const stampOf = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${hhmm(ms)}`; };

// The two forms of a wake. inbox: the cross-session message, which is the job's own prompt (the manifest's words, or
// the one-shot file's), with the host's pointer after it. typed: the fallback typed into the pane, one short line
// that names the job and leaves the prompt where it is. The pointer is the host's own words, made only from names
// that passed NAME, and times. w: { kind: 'job' | 'oneshot', name, prompt, slot, catchUp }.
export function wakeText(w) {
  const lead = w.kind === 'oneshot' ? `[nova-oneshot:${w.name}]` : `[nova-job:${w.name}]`;
  const when = w.catchUp ? `catch-up of the ${hhmm(w.slot)} slot, missed while the host could not wake you` : `the ${hhmm(w.slot)} slot`;
  const what = w.kind === 'oneshot' ? `your one-shot reminder is due (${when})` : `the job is due (${when})`;
  const inbox = `${w.prompt}\n\n[nova-host] ${what}.`;
  const where = w.kind === 'oneshot' ? 'Read it in ops/clock/oneshots.json.' : 'Run it as its crons.json entry says.';
  const short = w.kind === 'oneshot' ? 'your one-shot reminder is due' : 'the job is due';
  const typed = `${lead} Host wake${w.catchUp ? ' (catch-up)' : ''}: ${short}. ${where}`.replace(/\s+/g, ' ').slice(0, 180);
  return { inbox, typed };
}

// The digest lines (state/pending-digest.md). Each is a fixed template filled only with codes, names that passed
// NAME, counts and times.
export function digestLine(kind, p) {
  const list = (ps) => {
    const shown = ps.slice(0, 5).map((x) => `${x.name || (x.index !== null && x.index !== undefined ? `entry ${x.index + 1}` : 'the file')} ${x.code}${x.key ? ` (${x.key})` : ''}`);
    return `${shown.join('; ')}${ps.length > 5 ? `; and ${ps.length - 5} more` : ''}`;
  };
  if (kind === 'rejected') {
    const since = p.since ? `the version it read cleanly at ${stampOf(p.since)}` : 'nothing (no clean version yet)';
    if (p.problems.length === 1 && p.problems[0].code === 'unreadable') return `⚠️ Schedule | ${p.file} could not be read; the host keeps ${since}.`;
    return `⚠️ Schedule | ${p.file} edit rejected (${list(p.problems)}); the host keeps ${since}.`;
  }
  if (kind === 'config-defaults') return `⚠️ Schedule | ops/clock/config.json: ${list(p.problems)}; the host uses the default for each.`;
  if (kind === 'missed') {
    const part = (xs, word) => (xs.length ? `${word} ${xs.slice(0, 12).map((m) => `${m.name}${m.count > 1 ? ` ×${m.count}` : ''}`).join(', ')}${xs.length > 12 ? ` and ${xs.length - 12} more` : ''}` : null);
    const caught = part(p.missed.filter((m) => m.caughtUp), 'caught up');
    const skipped = part(p.missed.filter((m) => !m.caughtUp), 'skipped');
    return `Schedule | slots missed while the host could not wake the session: ${[caught, skipped].filter(Boolean).join('; ')}.`;
  }
  if (kind === 'wake-lost') return `⚠️ Schedule | the host could not wake the session for ${p.name} (${p.why}); the slot is ${p.caughtUp ? 'retried by its catch-up rule' : 'missed'}.`;
  return `Schedule | ${kind}`;
}
