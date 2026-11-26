// watchdog.mjs: how the host sees Nova, and what it decides from what it sees.
//
// The watchdog judges the session from three things only:
//   - its session stamp (state/session/stamps/<session id>.json, written by .claude/hooks/session-stamp.mjs on the
//     session's own prompt, tool and stop events): busy or idle, and when it last made progress. The stamp named by
//     the registry entry counts while it has not ended; when it has ended or is gone (after /clear, if the registry
//     keeps the old id), the newest unended stamp begun since the process started counts instead. The stamp that
//     counts, when it is there but is not a regular file the hook can write (tried for real, read-only attribute and
//     access list alike, once it has been idle a few minutes), or holds no believable stamp, is unusable: never passed
//     over for another session's, and never trusted as idle. An unusable stamp is dated from the last tick the host
//     saw it writable (or first looked at it), never from its own old time, so a file held for a tick by antivirus,
//     an indexer or a backup is no outage, and a lasting failure is one after stuckMinutes;
//   - the process table (ops/platform.mjs), through Claude Code's session registry (~/.claude/sessions/<pid>.json,
//     undocumented; its .json entries only, never the .key files): a session counts as alive only while its pid runs
//     and started when the entry says (platform.procStartMatches), so a pid reused after a reboot is not Nova. Only
//     the launcher's session is Nova (ops/clock/live.mjs): an entry whose own stamp says `live: false` (the
//     installer, a session the owner started by hand) is never counted, and no such stamp ever stands in for hers;
//   - the multiplexer pane of the session `nova`: there or not, dead or alive, back at its shell prompt, asking for
//     an answer.
// It never reads a transcript, and no pane text leaves this module: only the four facts above.
//
// What it decides (decide(), a pure function of the observation, the last state and the config):
//   up              the session is alive and either idle, however long, or busy with recent progress: nothing
//   stuck           alive, busy, and no progress for stuckMinutes (or no stamp at all that long, a stamp that
//                   ended that long ago, or an unusable stamp that long since the last time it can vouch for): one
//                   alert, and never a kill, a key or a relaunch
//   unregistered    no live session, but the pane shows something other than its shell (a stopped launch waiting
//                   for the owner, or a start in progress): one alert after startGraceMinutes, never a relaunch, a key
//                   or a kill; while it still waits, a reminder every waitingRealertMinutes
//   gone            no live session and no pane, a dead pane, or a pane back at its shell: after goneConfirmTicks
//                   ticks in a row, relaunch through the launcher; a failed relaunch is one alert and retries on a
//                   back-off
// The launcher's lock holds relaunches off only while it is a regular file dated within lockStaleSec (a directory, or a
// time more than a minute ahead, is logged once and not believed), and for one launcher run's length at most: a lock
// seen without a break for longer is one "down" alert, and so are launchInProgressAlertAnswers relaunches in a row
// that the launcher answered "launch in progress", which are backed off like failures.
// Each outage gets one alert at most, and one message when it ends, only when the host relaunched the session or had
// alerted. A stuck outage that turns into gone or unregistered is a new outage from the same moment: the stuck alert
// said the session was running, so a relaunch that then fails still sends its own. A relaunch whose wake line was not
// taken stays an outage until the stamp shows work after it. A hold (`host.mjs --hold <minutes>`) stops relaunches
// until it runs out, holdMaxMinutes from when it was set at most; the owner is told each time a hold is set or
// changed. A process table the host cannot read for processTableAlertTicks ticks is one alert of its own, and its
// return one message. So are the host's own faults (selfCheck()): faultAlertTicks ticks in a row in which it could not
// save its state, write its log or heartbeat, or finish its checks.
//
// The session can write the state folder and the stamps, so nothing read back from them is believed as it stands: a
// stamp time is used only when it is after zero and no later than a minute from now (believe()), and in a host state
// (sanitize()) every time is held to now, a relaunch is never put off past the longest back-off, and an outage, link
// or hold counts as told to the owner only when the host log holds the queued alert's key. That proof is only as
// strong as log.jsonl, which the session can append to: forging it takes a host restart (the running host never reads
// its state back), and every start is a host-started line in the log.
//
// Exports: observe(env), decide(obs, prev, cfg), afterLaunch(state, result, now, cfg), launcherAlert(state, reason,
// now), selfCheck(state, faults, now, cfg), sanitize(state, now, cfg, proven, anchorOk, ledger, scheduleLedger),
// freshState(), stillRunning(env, pid), panePid(bin, session), REASONS, STUCK_REASONS, FAULTS, keys. observe() also
// carries the process table, for the restart handler (ops/clock/restart.mjs) and the wake's fallback only, and the
// registry entry's inbox socket, for the wake (ops/clock/wake.mjs) only.
//
// Node built-ins only, and Nova's ops modules. British English in prose and logs; American English in identifiers.

import { readFileSync, readdirSync, lstatSync, openSync, closeSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { freshRestart, sanitizeRestart } from './restart.mjs';
import { freshSchedule, sanitizeSchedule } from './schedule.mjs';
import { novaEntries } from './live.mjs';
import * as platform from '../platform.mjs';

// Why a launch did not bring her back: the launcher's own stop reasons, and the host's.
export const REASONS = Object.freeze(['unknown-screen', 'first-run-prompt', 'dialog-mismatch', 'dialog-not-selected', 'dialog-persisted',
  'exited-during-start', 'start-timeout', 'wake-unconfirmed', 'mux-failed', 'launcher-failed', 'waiting-at-screen',
  'launcher-locked']);

// Why a live session counts as stuck.
export const STUCK_REASONS = Object.freeze(['no-progress', 'no-stamp', 'stamp-unusable']);

const MIN = 60 * 1000;

// What can go wrong in the host itself, in the order a message names them.
export const FAULTS = Object.freeze(['state-write', 'log-write', 'beat-write', 'tick']);

// Signs that a screen is asking for an answer (the launcher's list).
const ASKING = [/^[ \t]*[^\w\s][ \t]*\d+\.[ \t]+\S/m, /\b(?:Enter to (?:confirm|select|continue)|Esc to (?:cancel|exit|go back))\b/i, /\(y\/n\)/i];
const unframe = (text) => text.split('\n').map((l) => l.replace(/[─-╿]/g, ' ').replace(/\s+$/, '')).join('\n');
const SESSION_ID = /^[A-Za-z0-9-]{1,80}$/;

// ---------------------------------------------------------------------------
// Observation
// ---------------------------------------------------------------------------

function mux(bin, args) {
  const r = platform.muxRun(args, { env: { ...process.env, NOVA_LAUNCHER_MUX: bin } });
  return { status: r.status === null ? -1 : r.status, out: (r.stdout || '').replace(/\r\n/g, '\n') };
}

function observePane(bin, session) {
  if (mux(bin, ['has-session', '-t', session]).status !== 0) return { exists: false, dead: false, atShell: false, asking: false };
  const list = mux(bin, ['list-panes', '-a', '-F', '#{session_name}|#{pane_dead}']);
  const row = list.out.split('\n').find((l) => l.startsWith(`${session}|`));
  const dead = !!row && row.split('|')[1].trim() === '1';
  if (dead) return { exists: true, dead: true, atShell: false, asking: false };
  const cap = mux(bin, ['capture-pane', '-p', '-t', session]);
  const flat = unframe(cap.status === 0 ? cap.out : '');
  const lastLine = flat.trim().split('\n').pop() || '';
  return { exists: true, dead: false, atShell: platform.SHELL_PROMPT.test(lastLine), asking: ASKING.some((re) => re.test(flat)) };
}

// The process table (platform.processTable): pid, parent, name and start time of every process, and for the one
// process name the config gives, whether its command line holds the config's marker (`poller`). Command lines never
// leave the probe. NOVA_HOST_PROCS names a JSON fixture instead (tests). Null when the table cannot be read.
function processTable(env, poller) {
  if (env.NOVA_HOST_PROCS) {
    try { return JSON.parse(readFileSync(env.NOVA_HOST_PROCS, 'utf8')); } catch { return null; }
  }
  const markerName = poller ? platform.processName('bun', poller.processName) : '';
  const marker = poller && /^[A-Za-z0-9._@/-]+$/.test(poller.commandLineIncludes || '') ? poller.commandLineIncludes : '';
  const rows = platform.processTable({ markerName, marker });
  return rows && rows.map((r) => ({ pid: r.pid, ppid: r.ppid, name: r.name, start: r.start, poller: r.marker }));
}

// Whether a registry entry is a running process that started when the entry says. With no table, every entry
// counts as alive: the safe side is to relaunch nothing.
function alive(entry, table) {
  if (!table) return true;
  const pid = Number(entry.pid);
  const row = table.find((p) => Number(p.pid) === pid);
  if (!row) return false;
  const m = platform.procStartMatches(entry.procStart, row);
  return m === null ? true : m;
}

function registry(dir, repoDir) {
  let names = [];
  try { names = readdirSync(dir).filter((f) => /^\d+\.json$/.test(f)); } catch { return []; }
  const want = platform.normDir(repoDir);
  const out = [];
  for (const f of names) {
    try {
      const j = JSON.parse(readFileSync(join(dir, f), 'utf8'));
      if (j && platform.normDir(j.cwd) === want && (j.kind === undefined || j.kind === 'interactive')) out.push(j);
    } catch { /* a half-written entry is skipped */ }
  }
  return out;
}

// A time read from a file Nova can write, as the host will use it: a moment after zero and no later than now, with a
// minute's grace for a write that lands during the tick. Anything else is no time at all.
function believe(v, now) {
  return Number.isFinite(v) && v > 0 && v <= now + MIN ? Math.min(v, now) : null;
}

// A stamp's text as the host will use it, or null when it is not a stamp with believable times.
function parseStamp(text, now) {
  let s;
  try { s = JSON.parse(text); } catch { return null; }
  if (!s || typeof s !== 'object' || !['busy', 'idle', 'ended'].includes(s.state)) return null;
  const lastProgressAt = believe(s.lastProgressAt, now);
  const at = believe(s.at, now);
  if (lastProgressAt === null || at === null) return null;
  return { state: s.state, live: typeof s.live === 'boolean' ? s.live : null, lastProgressAt, at, startedAt: believe(s.startedAt, now), since: believe(s.since, now),
    lastEvent: typeof s.lastEvent === 'string' ? s.lastEvent.slice(0, 40) : null };
}

function readOneStamp(dir, name, now) {
  try { return parseStamp(readFileSync(join(dir, name), 'utf8'), now); } catch { return null; }
}

// Whether her hook can still write her stamp, tried for real as the same user (the host runs as the owner, as she does):
// her stamp opened for writing and closed at once, nothing written; then a probe file made and removed in the stamps
// folder, as the hook makes its temporary file there and renames it over the stamp. A permission check alone is not
// enough: on Windows it sees only the read-only attribute, never a deny entry in an access list. A failed try is
// retried within the tick, so a sharing clash with the hook's own rename is not taken for a stamp she cannot write.
// Only a stamp idle for PROBE_IDLE_MS is tried, so the probe never holds a stamp her hook is busy rewriting: a busy
// stamp the hook cannot write stops moving and is stuck by its own age, and a fresh idle one is tried a few ticks on.
// A host that dies mid-probe leaves its probe file behind; the next host sweeps it (host.mjs).
const PROBE_TRIES = 3;
const PROBE_GAP_MS = 50;
const PROBE_IDLE_MS = 3 * MIN;
const probeWanted = (stamp, now) => stamp.state === 'idle' && now - stamp.at >= PROBE_IDLE_MS;
function canWrite(dir, path) {
  const probe = join(dir, `.host-probe-${process.pid}.tmp`);
  for (let i = 0; i < PROBE_TRIES; i++) {
    if (i > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, PROBE_GAP_MS);
    try {
      closeSync(openSync(path, 'r+'));
      closeSync(openSync(probe, 'wx'));
      unlinkSync(probe);
      return true;
    } catch { try { unlinkSync(probe); } catch { /* never made, or not ours to remove */ } }
  }
  return false;
}

// Her own stamp file as it stands: missing; a stamp; or unusable, when it is there but is not a regular file her hook
// can write (canWrite()), or does not hold a believable stamp. An unusable stamp carries the last time it can vouch
// for: its own `at` when it can be read, else the file's time.
function ownStamp(dir, name, now) {
  const path = join(dir, name);
  let st;
  try { st = lstatSync(path); } catch (e) { return e && e.code === 'ENOENT' ? { missing: true } : { unusable: true, since: null }; }
  const stamp = st.isFile() ? readOneStamp(dir, name, now) : null;
  if (stamp && (!probeWanted(stamp, now) || canWrite(dir, path))) return { stamp };
  return { unusable: true, since: (stamp && stamp.at) ?? believe(st.mtimeMs, now) };
}

// Her stamp: the one her registry entry names, unless it has ended or is gone. Then the newest unended stamp begun
// since her process started, since /clear may leave the registry naming the old session.
// An ended stamp with nothing newer is returned as it is, and classify() judges it by its age. A stamp of her own
// that is there but unusable is never passed over for another session's: it counts as no stamp since the last time
// it can vouch for ({ state: 'unusable', since }). The newest stamp taken in its place is tried as her own is.
function readStamp(dir, entry, now) {
  const own = SESSION_ID.test(entry.sessionId) ? ownStamp(dir, `${entry.sessionId}.json`, now) : { missing: true };
  if (own.unusable) return { state: 'unusable', since: own.since ?? entry.startedAt ?? now };
  if (own.stamp && own.stamp.state !== 'ended') return own.stamp;
  let best = null;
  let bestName = null;
  if (entry.startedAt !== null) {
    let names = [];
    try { names = readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { /* no stamps */ }
    for (const f of names) {
      const s = readOneStamp(dir, f, now);
      if (s && s.live !== false && s.state !== 'ended' && s.startedAt !== null && s.startedAt >= entry.startedAt && (best === null || s.at > best.at)) { best = s; bestName = f; }
    }
  }
  if (best && probeWanted(best, now) && !canWrite(dir, join(dir, bestName))) return { state: 'unusable', since: best.at };
  return best || own.stamp || null;
}

// The latest moment any stamp shows her doing something: the best guess at when an outage began, when the host
// itself was down too.
function latestStampAt(dir, now) {
  let best = null;
  let names = [];
  try { names = readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return null; }
  for (const f of names) {
    const s = readOneStamp(dir, f, now);
    if (s && s.live !== false && (best === null || s.at > best)) best = s.at;
  }
  return best;
}

function underNova(table, novaPid) {
  const byPid = new Map(table.map((p) => [Number(p.pid), p]));
  return table.some((p) => {
    if (!p.poller) return false;
    let cur = p;
    for (let depth = 0; depth < 8 && cur; depth++) {
      if (Number(cur.ppid) === Number(novaPid)) return true;
      cur = byPid.get(Number(cur.ppid));
    }
    return false;
  });
}

// The hold file as written (decide() bounds it).
function readHold(stateDir) {
  try {
    const h = JSON.parse(readFileSync(join(stateDir, 'hold.json'), 'utf8'));
    return h && Number.isFinite(h.until) && Number.isFinite(h.setAt) ? { until: h.until, setAt: h.setAt } : null;
  } catch { return null; }
}

// The launcher's lock: 'running' only while it is a regular file dated within lockStaleSec, and at most a minute
// ahead; 'stale' when older; 'future' or 'not-file' for a lock no launcher left (decide() logs those once); 'none'.
function launcherLock(stateDir, now, staleSec) {
  let st;
  try { st = lstatSync(join(stateDir, 'launcher.lock')); } catch { return 'none'; }
  if (!st.isFile()) return 'not-file';
  const age = now - st.mtimeMs;
  if (age < -MIN) return 'future';
  return age < staleSec * 1000 ? 'running' : 'stale';
}

// Everything decide() needs, read from the world. ctx: { now, cfg, launcher: { session, repoDir, lockStaleSec, runSec },
// paths: { stateDir, stampDir, sessionsDir }, muxBin, env }.
export function observe(ctx) {
  const { now, cfg, launcher, paths, muxBin, env } = ctx;
  // The restart handler's check that Telegram came back marks the same process, and only while this check is on.
  const poller = cfg.telegramPoller && cfg.telegramPoller.enabled ? cfg.telegramPoller : null;
  const table = processTable(env, poller);
  const entries = registry(paths.sessionsDir, launcher.repoDir);
  // Only the launcher's session is Nova (ops/clock/live.mjs): an entry whose stamp says otherwise is never counted.
  const live = novaEntries(entries.filter((e) => alive(e, table)), paths.stampDir);
  const e = live[0] || null;
  // Her inbox socket as the registry names it, for the wake (ops/clock/wake.mjs) to check her inbox record against.
  const entry = e ? { pid: Number(e.pid), sessionId: String(e.sessionId || ''), startedAt: believe(Number(e.startedAt), now),
    socket: typeof e.messagingSocketPath === 'string' ? e.messagingSocketPath.slice(0, 260) : null } : null;
  const lock = launcherLock(paths.stateDir, now, launcher.lockStaleSec);
  return {
    now,
    procsOk: table !== null,
    entry,
    stamp: entry ? readStamp(paths.stampDir, entry, now) : null,
    latestStampAt: latestStampAt(paths.stampDir, now),
    pane: observePane(muxBin, launcher.session),
    launcherLock: lock,
    launcherRunning: lock === 'running',
    // The longest a launcher run can hold the lock: past this, a lock seen without a break is one that will not clear.
    launcherBoundMs: (launcher.lockStaleSec + launcher.runSec) * 1000,
    hold: readHold(paths.stateDir),
    poller: poller && entry && table ? underNova(table, entry.pid) : null,
    // For the restart handler (ops/clock/restart.mjs) only; decide() never reads it.
    table,
  };
}

// Whether a process still runs, for the restart handler's wait on her exit: the process-table fixture in tests,
// else a signal-0 probe (cheap enough to ask every second).
export function stillRunning(env, pid) {
  if (env.NOVA_HOST_PROCS) {
    try { return JSON.parse(readFileSync(env.NOVA_HOST_PROCS, 'utf8')).some((p) => Number(p.pid) === pid); } catch { return true; }
  }
  return platform.processAlive(pid);
}

// The pid of the shell in her the multiplexer pane, or null.
export function panePid(bin, session) {
  const list = mux(bin, ['list-panes', '-a', '-F', '#{session_name}|#{pane_pid}']);
  if (list.status !== 0) return null;
  const row = list.out.split('\n').find((l) => l.startsWith(`${session}|`));
  const pid = row ? Number(row.split('|')[1]) : NaN;
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

// ---------------------------------------------------------------------------
// Decision
// ---------------------------------------------------------------------------

export function freshState() {
  return {
    v: 1,
    nova: { status: null, lastSeenAlive: null, goneTicks: 0, outage: null, stampSeen: null },
    telegram: { missingSince: null, alerted: false },
    hold: { seen: null, ended: true },
    alertsCursor: 0,
    procsOk: true,
    procsFail: null,
    fault: null,
    launcherLock: null,
    restart: freshRestart(),
    schedule: freshSchedule(),
    outbox: [],
  };
}

const STATUSES = [null, 'up', 'stuck', 'unregistered', 'gone'];
const KINDS = ['stuck', 'unregistered', 'gone'];
const OUTAGE_ID = /^[0-9a-f-]{36}$/;
const isTime = (v) => Number.isFinite(v) && v > 0;

// The key a queued alert is logged with, by which a later load proves it was told.
export const keys = Object.freeze({
  outage: (o) => `outage:${o.id}`,
  telegram: (since) => `telegram:${since}`,
  hold: (h) => `hold:${h.setAt}:${h.until}`,
  procs: (since) => `procs:${since}`,
  fault: (since) => `fault:${since}`,
});

// A state read back from disk, made safe to act on. proven(key) says whether the host log holds a queued alert with
// that key; anchorOk(session, at) whether a restart's anchor is still in her transcript, and ledger(id) what the host
// log says of that restart (restart.mjs); scheduleLedger what it says the schedule decided (schedule.mjs). Returns { state, changed: [field paths it would not believe] }, or null for something that is not a
// host state at all.
export function sanitize(raw, now, cfg, proven, anchorOk, ledger, scheduleLedger) {
  if (!raw || typeof raw !== 'object' || raw.v !== 1 || !raw.nova || typeof raw.nova !== 'object' || !Array.isArray(raw.outbox)) return null;
  const s = freshState();
  const past = (v) => (isTime(v) && v <= now ? v : null);
  const k = raw.nova;
  s.nova.status = STATUSES.includes(k.status) ? k.status : null;
  s.nova.lastSeenAlive = past(k.lastSeenAlive);
  s.nova.goneTicks = Number.isInteger(k.goneTicks) && k.goneTicks >= 0 ? k.goneTicks : 0;
  const seen = k.stampSeen;
  s.nova.stampSeen = seen && typeof seen === 'object' && Number.isInteger(seen.pid) && past(seen.at) !== null ? { pid: seen.pid, at: seen.at } : null;
  const o = k.outage;
  if (o && typeof o === 'object' && KINDS.includes(o.kind)) {
    const id = typeof o.id === 'string' && OUTAGE_ID.test(o.id) ? o.id : randomUUID();
    const longest = Math.max(...cfg.relaunchBackoffMinutes) * MIN;
    s.nova.outage = {
      id,
      kind: o.kind,
      since: past(o.since),
      openedAt: past(o.openedAt) ?? now,
      firstSeenAt: past(o.firstSeenAt) ?? now,
      alerted: o.alerted === true && proven(keys.outage({ id })),
      reason: typeof o.reason === 'string' && (REASONS.includes(o.reason) || STUCK_REASONS.includes(o.reason)) ? o.reason : null,
      toldAt: past(o.toldAt) ?? (o.alerted === true ? now : null),
      firstToldAt: past(o.firstToldAt) ?? past(o.toldAt) ?? (o.alerted === true ? now : null),
      attempts: Number.isInteger(o.attempts) && o.attempts >= 0 ? o.attempts : 0,
      inProgress: Number.isInteger(o.inProgress) && o.inProgress >= 0 ? o.inProgress : 0,
      nextLaunchAt: Number.isFinite(o.nextLaunchAt) && o.nextLaunchAt > 0 ? Math.min(o.nextLaunchAt, now + longest) : 0,
      held: o.held === true,
      awaitProgressAfter: past(o.awaitProgressAfter),
      lockSeenAt: past(o.lockSeenAt),
    };
  }
  const t = raw.telegram || {};
  s.telegram.missingSince = past(t.missingSince);
  s.telegram.alerted = t.alerted === true && s.telegram.missingSince !== null && proven(keys.telegram(s.telegram.missingSince));
  const h = raw.hold || {};
  if (h.seen && isTime(h.seen.setAt) && isTime(h.seen.until) && (h.seen.until <= now || proven(keys.hold(h.seen)))) s.hold.seen = { setAt: h.seen.setAt, until: h.seen.until };
  s.hold.ended = h.ended !== false || s.hold.seen === null;
  s.alertsCursor = Number.isInteger(raw.alertsCursor) && raw.alertsCursor >= 0 ? raw.alertsCursor : 0;
  s.procsOk = raw.procsOk !== false;
  s.launcherLock = ['future', 'not-file'].includes(raw.launcherLock) ? raw.launcherLock : null;
  const pf = raw.procsFail;
  if (pf && typeof pf === 'object' && past(pf.since) !== null) {
    s.procsFail = { since: pf.since, ticks: Number.isInteger(pf.ticks) && pf.ticks >= 0 ? pf.ticks : 0, alerted: pf.alerted === true && proven(keys.procs(pf.since)) };
  }
  const hf = raw.fault;
  if (hf && typeof hf === 'object' && past(hf.since) !== null) {
    s.fault = {
      since: hf.since,
      ticks: Number.isInteger(hf.ticks) && hf.ticks >= 0 ? hf.ticks : 0,
      alerted: hf.alerted === true && proven(keys.fault(hf.since)),
      reasons: Array.isArray(hf.reasons) ? FAULTS.filter((r) => hf.reasons.includes(r)) : [],
    };
  }
  s.restart = sanitizeRestart(raw.restart, now, cfg, anchorOk, ledger);
  s.schedule = sanitizeSchedule(raw.schedule, now, scheduleLedger);
  s.outbox = raw.outbox.filter((m) => m && typeof m === 'object' && typeof m.template === 'string' && m.params && typeof m.params === 'object')
    .map((m) => ({ ...m, createdAt: past(m.createdAt) ?? now, nextAt: Math.min(Number.isFinite(m.nextAt) ? m.nextAt : now, now + 3600 * 1000), attempts: Number.isInteger(m.attempts) ? m.attempts : 0 }));

  const changed = [];
  const walk = (a, b, path) => {
    if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
      for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) walk(a[key], b[key], path ? `${path}.${key}` : key);
    } else if (JSON.stringify(a) !== JSON.stringify(b) && !(a === undefined && b === null)) changed.push(path);
  };
  walk(raw, s, '');
  return { state: s, changed };
}

// The stamp as classify() judges it. An unusable stamp is dated from the last tick the host saw her stamp writable, or
// the first tick it looked at her session (k.stampSeen), when that is later than the stamp can vouch for itself: a
// short failure is not an outage, and a lasting one still is after stuckMinutes. Updates k.stampSeen.
function vouch(obs, k) {
  const e = obs.entry;
  if (!e || !obs.stamp) return obs;
  if (obs.stamp.state !== 'unusable') { k.stampSeen = { pid: e.pid, at: obs.now }; return obs; }
  if (!k.stampSeen || k.stampSeen.pid !== e.pid) k.stampSeen = { pid: e.pid, at: obs.now };
  return { ...obs, stamp: { ...obs.stamp, since: Math.max(obs.stamp.since, k.stampSeen.at) } };
}

function classify(obs, cfg) {
  const { now, entry, stamp, pane } = obs;
  const stuckMs = cfg.stuckMinutes * MIN;
  if (entry) {
    // Her stamp is there but cannot be written or believed: what it says is not trusted, idle least of all.
    if (stamp && stamp.state === 'unusable') return now - stamp.since >= stuckMs ? { status: 'stuck', since: stamp.since, reason: 'stamp-unusable' } : { status: 'up' };
    if (stamp && stamp.state === 'busy' && now - stamp.lastProgressAt >= stuckMs) return { status: 'stuck', since: stamp.lastProgressAt, reason: 'no-progress' };
    // Her stamp ended and nothing newer: a clean exit still under way, or a session whose hook no longer writes.
    if (stamp && stamp.state === 'ended' && now - stamp.at >= stuckMs) return { status: 'stuck', since: stamp.at, reason: 'no-stamp' };
    if (!stamp && entry.startedAt && now - entry.startedAt >= stuckMs) return { status: 'stuck', since: entry.startedAt, reason: 'no-stamp' };
    return { status: 'up' };
  }
  if (pane.exists && !pane.dead && !pane.atShell) return { status: 'unregistered' };
  return { status: 'gone' };
}

// When an outage began (null when unknown) and when the host opened it: every outage-ended line carries both, so dark
// hours can be measured from the log alone.
const span = (o) => ({ since: o.since, openedAt: o.openedAt });

// An outage that ends gets its message only when the owner heard of it, or when the host brought her back.
function endOutage(s, o, now, acts) {
  if (o.kind === 'stuck') {
    if (o.alerted) acts.push({ type: 'alert', template: 'moving', params: { from: o.since, to: now } });
  } else if (o.alerted || o.attempts > 0) {
    acts.push({ type: 'alert', template: 'back', params: { from: o.since, to: now }, missed: true });
  }
  acts.push({ type: 'log', event: 'outage-ended', kind: o.kind, notified: o.kind === 'stuck' ? o.alerted : (o.alerted || o.attempts > 0), ...span(o) });
  s.nova.outage = null;
}

function openOutage(s, kind, since, now) {
  s.nova.outage = { id: randomUUID(), kind, since: isTime(since) && since <= now ? since : null, openedAt: now, firstSeenAt: now, alerted: false, toldAt: null, firstToldAt: null, reason: null, attempts: 0, inProgress: 0, nextLaunchAt: 0, held: false, awaitProgressAfter: null, lockSeenAt: null };
  return s.nova.outage;
}

function downAlert(o, reason, acts, now) {
  o.alerted = true;
  o.reason = reason;
  told(o, now);
  acts.push({ type: 'alert', template: 'down', params: { from: o.since, reason }, key: keys.outage(o) });
}

// When the outage was last told to the owner, and first.
function told(o, now) {
  o.toldAt = now;
  if (!isTime(o.firstToldAt)) o.firstToldAt = now;
}

// A launcher that seems to be running holds relaunches and the "down" alert off for one run's length at most: a lock
// seen without a break for longer than that will not clear, and is the outage's alert.
function boundLock(o, obs, now, acts) {
  if (!obs.launcherRunning) { o.lockSeenAt = null; return; }
  if (!isTime(o.lockSeenAt)) o.lockSeenAt = now;
  if (!o.alerted && now - o.lockSeenAt >= obs.launcherBoundMs) downAlert(o, 'launcher-locked', acts, now);
}

function backOff(o, now, cfg) {
  const backoff = cfg.relaunchBackoffMinutes;
  o.nextLaunchAt = now + backoff[Math.min(o.attempts - 1, backoff.length - 1)] * MIN;
}

// A stuck outage whose process has gone: the stuck alert told the owner she was running, so what follows is a new
// outage from the same moment, with its own alert.
function leaveStuck(s, o, kind, now, acts) {
  acts.push({ type: 'log', event: 'outage-ended', kind: 'stuck', notified: false, became: kind, ...span(o) });
  return openOutage(s, kind, o.since, now);
}

// A hold as the host will honour it: none if it says it was set in the future, and never longer than holdMaxMinutes
// from when it was set.
function boundHold(h, now, cfg) {
  if (!h || h.setAt > now + MIN) return null;
  return { setAt: h.setAt, until: Math.min(h.until, Math.min(h.setAt, now) + cfg.holdMaxMinutes * MIN) };
}

export function decide(obs, prev, cfg) {
  const s = structuredClone(prev);
  const acts = [];
  const { now } = obs;
  const st = classify(vouch(obs, s.nova), cfg);

  if (obs.procsOk !== s.procsOk) {
    acts.push({ type: 'log', event: obs.procsOk ? 'process-table-back' : 'process-table-failed' });
    s.procsOk = obs.procsOk;
  }
  // While the table cannot be read every registry entry counts as alive, so nothing is relaunched: the owner is told
  // once it has lasted processTableAlertTicks ticks.
  if (!obs.procsOk) {
    if (!s.procsFail) s.procsFail = { since: now, ticks: 0, alerted: false };
    s.procsFail.ticks += 1;
    if (!s.procsFail.alerted && s.procsFail.ticks >= cfg.processTableAlertTicks) {
      s.procsFail.alerted = true;
      acts.push({ type: 'alert', template: 'blind', params: { from: s.procsFail.since }, key: keys.procs(s.procsFail.since) });
    }
  } else if (s.procsFail) {
    if (s.procsFail.alerted) acts.push({ type: 'alert', template: 'blind-back', params: { from: s.procsFail.since, to: now } });
    s.procsFail = null;
  }

  // A hold: told to the owner whenever it is set or changed, logged when it runs out.
  const hold = boundHold(obs.hold, now, cfg);
  const holdActive = !!hold && hold.until > now;
  const seen = s.hold.seen;
  if (hold && (!seen || seen.setAt !== hold.setAt || seen.until !== hold.until)) {
    s.hold.seen = { setAt: hold.setAt, until: hold.until };
    s.hold.ended = !holdActive;
    if (holdActive) acts.push({ type: 'alert', template: 'hold', params: { until: hold.until }, key: keys.hold(hold) });
  }
  if (!holdActive && !s.hold.ended) {
    s.hold.ended = true;
    acts.push({ type: 'log', event: 'hold-ended' });
    acts.push({ type: 'clear-hold' });
  }

  if (st.status !== s.nova.status) {
    acts.push({ type: 'log', event: 'status', from: s.nova.status, to: st.status, ...(st.reason ? { reason: st.reason } : {}) });
    s.nova.status = st.status;
  }
  // A launcher lock no launcher left (a directory, a time in the future) is not believed, and logged once.
  const oddLock = ['future', 'not-file'].includes(obs.launcherLock) ? obs.launcherLock : null;
  if (oddLock !== s.launcherLock) {
    if (oddLock) acts.push({ type: 'log', event: 'launcher-lock-ignored', why: oddLock });
    s.launcherLock = oddLock;
  }
  const lastAlive = s.nova.lastSeenAlive ?? obs.latestStampAt ?? null;
  let o = s.nova.outage;

  if (st.status === 'up' || st.status === 'stuck') {
    s.nova.lastSeenAlive = now;
    s.nova.goneTicks = 0;
  }

  // A relaunch whose wake line she did not take: up, but not back until her stamp shows work after the launch.
  const awaiting = !!o && Number.isFinite(o.awaitProgressAfter) && !(obs.stamp && obs.stamp.lastProgressAt > o.awaitProgressAfter);

  if (st.status === 'up') {
    if (o && !awaiting) endOutage(s, o, now, acts);
  } else if (st.status === 'stuck') {
    if (o && o.kind !== 'stuck') {
      if (awaiting) acts.push({ type: 'log', event: 'outage-ended', kind: o.kind, notified: o.alerted, became: 'stuck', ...span(o) });
      else endOutage(s, o, now, acts);
      o = null;
    }
    if (!o) o = openOutage(s, 'stuck', st.since, now);
    if (!o.alerted) {
      o.alerted = true;
      o.reason = st.reason;
      acts.push({ type: 'alert', template: 'stuck', params: { from: o.since, reason: st.reason, asking: !!obs.pane.asking }, key: keys.outage(o) });
    }
  } else if (st.status === 'unregistered') {
    if (o && o.kind === 'stuck') o = leaveStuck(s, o, 'unregistered', now, acts);
    if (!o) o = openOutage(s, 'unregistered', lastAlive, now);
    if (o.kind !== 'unregistered') { o.kind = 'unregistered'; o.firstSeenAt = now; }
    if (!obs.launcherRunning && !o.alerted && now - o.firstSeenAt >= cfg.startGraceMinutes * MIN) downAlert(o, o.reason || 'waiting-at-screen', acts, now);
    boundLock(o, obs, now, acts);
    // Still waiting at a screen: a reminder now and then, and never an answer to the screen or a session put in its
    // place, which are the owner's to choose.
    if (o.alerted && isTime(o.toldAt) && now - o.toldAt >= cfg.waitingRealertMinutes * MIN) {
      told(o, now);
      acts.push({ type: 'alert', template: 'still-waiting', params: { from: o.firstToldAt, to: now, reason: REASONS.includes(o.reason) ? o.reason : 'waiting-at-screen' } });
    }
  } else {
    s.nova.goneTicks += 1;
    if (o && o.kind === 'stuck') o = leaveStuck(s, o, 'gone', now, acts);
    if (!o) o = openOutage(s, 'gone', lastAlive, now);
    if (o.kind !== 'gone') o.kind = 'gone';
    o.awaitProgressAfter = null;
    if (holdActive) {
      if (!o.held) { o.held = true; acts.push({ type: 'log', event: 'held', until: hold.until }); }
    } else if (!obs.launcherRunning && s.nova.goneTicks >= cfg.goneConfirmTicks && now >= o.nextLaunchAt) {
      acts.push({ type: 'relaunch' });
    }
    boundLock(o, obs, now, acts);
  }

  // Her Telegram link, while she is alive.
  const t = s.telegram;
  if ((st.status === 'up' || st.status === 'stuck') && obs.poller !== null && cfg.telegramPoller && cfg.telegramPoller.enabled) {
    if (obs.poller === false) {
      if (t.missingSince === null) t.missingSince = now;
      if (!t.alerted && now - t.missingSince >= cfg.telegramPoller.graceMinutes * MIN) {
        t.alerted = true;
        acts.push({ type: 'alert', template: 'telegram-down', params: { from: t.missingSince }, key: keys.telegram(t.missingSince) });
      }
    } else {
      if (t.alerted) acts.push({ type: 'alert', template: 'telegram-back', params: { from: t.missingSince, to: now } });
      t.missingSince = null;
      t.alerted = false;
    }
  } else if (st.status === 'gone' || st.status === 'unregistered') {
    t.missingSince = null;
    t.alerted = false;
  }

  return { state: s, actions: acts };
}

// What a launcher run's one JSON line means for the outage. result: { outcome, reason, registered } or null.
export function afterLaunch(prev, result, now, cfg) {
  const s = structuredClone(prev);
  const acts = [];
  const o = s.nova.outage || openOutage(s, 'gone', s.nova.lastSeenAlive, now);
  o.attempts += 1;
  const outcome = result && result.outcome;
  if (outcome === 'launched' || outcome === 'running-elsewhere' || (outcome === 'already-running' && result.registered === true)) {
    s.nova.lastSeenAlive = now;
    s.nova.goneTicks = 0;
    s.nova.status = 'up';
    acts.push({ type: 'log', event: 'status', from: 'gone', to: 'up' });
    endOutage(s, o, now, acts);
  } else if (outcome === 'already-running') {
    o.kind = 'unregistered';
    o.firstSeenAt = now;
    o.inProgress = 0;
  } else if (outcome === 'launch-in-progress') {
    // The host saw no launcher running, yet the launcher found its lock held: a race with a run by hand once, a lock
    // it cannot clear when it keeps happening. Backed off like a failure, and an alert after a few in a row.
    o.inProgress += 1;
    backOff(o, now, cfg);
    if (!o.alerted && o.inProgress >= cfg.launchInProgressAlertAnswers) downAlert(o, 'launcher-locked', acts, now);
  } else {
    const reason = outcome === 'stopped' && REASONS.includes(result.reason) ? result.reason : 'launcher-failed';
    o.reason = reason;
    o.inProgress = 0;
    backOff(o, now, cfg);
    // She registered and sat idle without taking the wake line, so boot may not have run.
    if (reason === 'wake-unconfirmed') o.awaitProgressAfter = now;
    if (!o.alerted) downAlert(o, reason, acts, now);
  }
  return { state: s, actions: acts };

}

// The host's own health. faults: what failed since the last check (FAULTS codes). faultAlertTicks faulty ticks in a
// row are one alert, which goes from memory, and the first clean tick after it is one message.
export function selfCheck(prev, faults, now, cfg) {
  const s = structuredClone(prev);
  const acts = [];
  const got = FAULTS.filter((f) => faults.includes(f));
  if (got.length) {
    if (!s.fault) {
      s.fault = { since: now, ticks: 0, alerted: false, reasons: [] };
      acts.push({ type: 'log', event: 'host-fault', reasons: got });
    }
    const f = s.fault;
    f.ticks += 1;
    f.reasons = FAULTS.filter((r) => got.includes(r) || f.reasons.includes(r));
    if (!f.alerted && f.ticks >= cfg.faultAlertTicks) {
      f.alerted = true;
      acts.push({ type: 'alert', template: 'host-fault', params: { from: f.since, reasons: f.reasons }, key: keys.fault(f.since) });
    }
  } else if (s.fault) {
    if (s.fault.alerted) acts.push({ type: 'alert', template: 'host-fault-back', params: { from: s.fault.since, to: now } });
    acts.push({ type: 'log', event: 'host-fault-cleared', notified: s.fault.alerted });
    s.fault = null;
  }
  return { state: s, actions: acts };
}

// A stop the launcher queued in alerts.jsonl. When the host ran that launch, its outage has already been told, so
// the line changes nothing. A Telegram poller that would not end is not a stop: the launch went on, so it is a message
// of its own and never opens an outage.
export function launcherAlert(prev, reason, now) {
  const s = structuredClone(prev);
  if (reason === 'stale-poller-survived') return { state: s, actions: [{ type: 'alert', template: 'poller-held', params: {} }] };
  const acts = [];
  const why = REASONS.includes(reason) ? reason : 'launcher-failed';
  let o = s.nova.outage;
  if (!o) o = openOutage(s, 'unregistered', s.nova.lastSeenAlive, now);
  if (!o.alerted) downAlert(o, why, acts, now);
  return { state: s, actions: acts };
}
