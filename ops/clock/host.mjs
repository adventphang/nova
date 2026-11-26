#!/usr/bin/env node
// host.mjs: the host: one long-running process outside Nova's session that watches her, relaunches her when her
// process is gone, alerts the owner when she is stuck, tells the owner through the Telegram Bot API, and is her clock.
//
// The host service starts it (ops/service.mjs: a Task Scheduler task on Windows, a systemd user service on Linux) and
// starts it again if it dies. It never kills Nova. The watchdog (ops/clock/watchdog.mjs) judges her from her session
// stamps, the process table and her multiplexer pane, and the only way it brings her back is the launcher
// (ops/launcher.mjs), run when her process is gone. The one time the host types into her pane is a restart on the
// owner's word (ops/clock/restart.mjs): `/exit` and Enter, once a request from her quotes the owner's own recent
// authenticated message (checked against her transcript by the memory anchor code) and nothing is in flight. Every
// message it sends is a fixed template (ops/clock/alerts.mjs).
//
// One tick, every tickSec: look at her, decide, relaunch if the decision says so, take in a restart request and move
// a restart on (restart.mjs), take in any stop the launcher queued, wake her for what is due (scheduler.mjs), check the
// host's own health, send what is due, and save the state. The running host keeps its state in memory and reads
// host-state.json only when it starts, and even then believes it only as far as sanitize() allows: the session can
// write the state folder, and nothing written there may quiet its own watchdog. A file in it that cannot be written
// (read-only, a directory, a full disk, a lock held by something else) never stops a tick: the relaunch and the
// messages go ahead from memory, the log falls back to stderr, and faultAlertTicks faulty ticks in a row are one alert
// of their own, with one message when they end. The heartbeat says whether the last tick was clean. One alert per
// outage, one message when it ends; nothing for a quiet session that is idle. After a reboot the outage runs from the
// last time the host (or her stamps) saw her alive, and the message on her return names the runs from the job
// manifest (crons.json) that fell in it. The running host logs host-alive once an hour.
//
// After each clean tick the host pings the optional off-machine dead-man alarm (ops/clock/heartbeat.mjs) once its
// period is up. The ping runs beside the ticks and is never waited on, and a failed one is logged and tried again; it
// is never a fault of the tick. A host that cannot finish a clean tick stops pinging, so Healthchecks.io raises the
// alarm for a wedged host as it does for a dead machine.
//
// The log as proof, and its limit. log.jsonl sits in a folder the session can write, so it is the host's record, never
// a proof against the session. The running host's alerts do not depend on it: it decides and tells the owner from
// memory, and never reads its own log back while it runs. It reads the log only when it starts, so that an outage
// already told, a word of the owner's already used for a restart, or a slot already decided is not told, replayed or
// fired again; a line forged there can therefore quiet one alert or hold back one restart, and only across a host
// restart, which is itself a host-started line.
//
// The host is also the clock (ops/clock/scheduler.mjs), and only a clock: it holds what keeps Nova alive and on time,
// never what she does for the owner, so it runs no check and reads no source. Every tick it reads the job manifest,
// the one-shot file and the job config again, so edits take effect within a minute with no restart; an edit that
// does not read cleanly is rejected with one digest line and the last clean version keeps running. While she is up
// and not being restarted, each due slot is decided by that job's catch-up rule (schedule.mjs), and wakes her with its
// prompt, as does a one-shot. A wake goes to her inbox socket, or typed into her pane when that fails
// (ops/clock/wake.mjs), and carries only the job's own prompt and the host's pointer.
//
// A dry run (--dry) ticks as normal and writes its heartbeat and log with dry: true, but never runs the launcher,
// never types into a pane or wakes the session, never sends Telegram and never pings. The service installs it this
// way for a test (ops/service.mjs install --dry).
//
// Usage:
//   node ops/clock/host.mjs [--dry]         run until stopped (the host service runs this)
//   node ops/clock/host.mjs --once [--dry]  one tick, then exit (tests; a look by hand)
//   node ops/clock/host.mjs --hold <min>    no relaunch for <min> minutes (at most holdMaxMinutes), for a stop on
//                                           purpose; the host tells the owner it was set
//   node ops/clock/host.mjs --release       end a hold early
//   node ops/clock/host.mjs --ping          one dead-man ping now, beside any running host (the owner's check after
//                                           saving the ping URL); prints whether it went, never the URL
//   node ops/clock/host.mjs --schedule      what the host runs, read from the files now: each enabled job with its
//                                           next slot and catch-up rule, the one-shots, whether each file reads
//                                           cleanly and whether a host is running; it changes nothing
// Output: one JSON line {outcome, ...}. Exit 0 when it ran, held, released, pinged, listed the schedule, or found
// another host running; 1 when it refused (bad arguments or config) or --ping did not get through; a crash exits
// non-zero, so the service sees a failure.
//
// Files (state folder, default state/host/, gitignored):
//   log.jsonl          the host log, shared with the launcher: one line per event {t, source, event, ...}; every
//                      relaunch, alert, outage and change of status is here
//   host-state.json    the watchdog's memory across restarts, and the outbox (written every tick, read at start)
//   host.json          heartbeat {pid, startedAt, tickAt, lastTickOk, lastGoodTickAt, beatAt, status, ping, dry?};
//                      ping is {configured, lastOkAt, failingSince, problem}, never the URL
//   host.lock          held while a host runs; a second host exits at once
//   hold.json          a hold, while one is set (read every tick; bounded and announced by the watchdog)
//   alerts.jsonl       stops, and stale Telegram pollers that would not end, the launcher queued (read here from a
//                      cursor, never rewritten)
//   launcher.lock      the launcher's own (ops/launcher.mjs); the watchdog judges whether to believe it
//   schedule.json      the clock as it stands, every tick (scheduler.mjs)
//   manifest-good.json, oneshots-good.json, config-good.json
//                      the last clean version of each of the three schedule files, kept for a host restart
// and, in the session folder (state/session/, gitignored): restart-request.json (taken and removed), restart-result.json
// (the latest restart outcome), busy/ (busy markers, ops/clock/busy.mjs), stamps/, and inbox.json (the inbox socket,
// written by the stamp hook). Digest lines go to state/pending-digest.md.
// Overrides for tests: NOVA_LAUNCHER_STATE (the state folder), NOVA_LAUNCHER_MUX, NOVA_LAUNCHER_SESSIONS_DIR (as for
// the launcher), NOVA_SESSION_STAMP_DIR, NOVA_HOST_PROCS (a process-table fixture), NOVA_HOST_LAUNCHER (a .mjs
// stand-in for the launcher), NOVA_HOST_CRONS (the manifest), NOVA_HOST_NOW (the clock, with --once only),
// NOVA_HOST_CONFIG (another config, only with NOVA_LAUNCHER_STATE), NOVA_HOST_LAUNCHER_CONFIG (another copy of
// ops/launcher.json for the host's own reading of it, only with NOVA_LAUNCHER_STATE), alerts.mjs's three and
// heartbeat.mjs's two, and for the restart handler NOVA_HOST_SESSION_DIR (the session folder) and
// NOVA_HOST_TRANSCRIPT_DIR (the transcripts), each only with NOVA_LAUNCHER_STATE; for the clock NOVA_HOST_ONESHOTS,
// NOVA_HOST_JOB_CONFIG and NOVA_HOST_DIGEST_DIR, only with NOVA_LAUNCHER_STATE, and in a test state folder none of
// the schedule files is read unless its override names it.
//
// Node built-ins only, and Nova's own modules. British English in prose and logs; American English in identifiers.

import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync, appendFileSync, mkdirSync, openSync, closeSync, unlinkSync, renameSync, statSync,
  readSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { observe, decide, afterLaunch, launcherAlert, selfCheck, freshState, sanitize, stillRunning, panePid } from './watchdog.mjs';
import { restartTick, anchorStillThere, restartLedger, sanitizeRestart } from './restart.mjs';
import { queue, deliver, apiBase } from './alerts.mjs';
import { missedRuns, nextSlot } from './cron.mjs';
import { pingTarget, pingRound, checkConfig, pingOverrides } from './heartbeat.mjs';
import { scheduleTick, sources } from './scheduler.mjs';
import { freshSchedule, sanitizeSchedule, scheduleLedger, parseCatchUp } from './schedule.mjs';
import { appendDigest } from '../../state/hooks/memory-io.mjs';
import * as platform from '../platform.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..');
const env = process.env;
const BEAT_MS = 10 * 1000;
const STALE_BEAT_MS = 60 * 1000;
// The running host logs host-alive this often, so a stretch with no line at all is a stretch it was not running.
const ALIVE_MS = 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Arguments, config, paths
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const out = { once: false, dry: false, hold: null, release: false, ping: false, schedule: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--once') out.once = true;
    else if (a === '--dry') out.dry = true;
    else if (a === '--hold') { out.hold = Number(argv[++i]); if (!Number.isInteger(out.hold) || out.hold < 1) throw new Error('--hold takes whole minutes'); }
    else if (a === '--release') out.release = true;
    else if (a === '--ping') out.ping = true;
    else if (a === '--schedule') out.schedule = true;
    else throw new Error(`unknown argument ${a}`);
  }
  if ([out.once, out.hold !== null, out.release, out.ping, out.schedule].filter(Boolean).length > 1) throw new Error('one of --once, --hold, --release, --ping, --schedule');
  if (out.dry && (out.hold !== null || out.release || out.ping || out.schedule)) throw new Error('--dry is for a run or --once only');
  if (env.NOVA_HOST_NOW && !out.once) throw new Error('NOVA_HOST_NOW is for --once only');
  // Messages go to the owner's own chat; another chat id is for a test world only.
  if (env.NOVA_HOST_LAUNCHER_CONFIG && !env.NOVA_LAUNCHER_STATE) throw new Error('NOVA_HOST_LAUNCHER_CONFIG is for a test state folder only');
  if (env.NOVA_OWNER_CHAT_ID && !env.NOVA_LAUNCHER_STATE) throw new Error('NOVA_OWNER_CHAT_ID is for a test state folder only');
  for (const k of ['NOVA_HOST_SESSION_DIR', 'NOVA_HOST_TRANSCRIPT_DIR', 'NOVA_HOST_CRONS', 'NOVA_HOST_ONESHOTS', 'NOVA_HOST_JOB_CONFIG', 'NOVA_HOST_DIGEST_DIR']) {
    if (env[k] && !env.NOVA_LAUNCHER_STATE) throw new Error(`${k} is for a test state folder only`);
  }
  return out;
}

const pos = (v) => typeof v === 'number' && v > 0;
const whole = (v, lo, hi) => Number.isInteger(v) && v >= lo && v <= hi;

// The clock's block of the config.
function scheduleProblems(sc) {
  if (!sc || typeof sc !== 'object') return ['schedule is missing'];
  const p = [];
  if (typeof sc.enabled !== 'boolean') p.push('schedule.enabled must be true or false');
  if (!whole(sc.onTimeGraceMinutes, 1, 60)) p.push('schedule.onTimeGraceMinutes must be 1-60');
  if (!whole(sc.maxCatchUpDays, 1, 14)) p.push('schedule.maxCatchUpDays must be 1-14');
  if (!whole(sc.runMaxMinutes, 1, 240)) p.push('schedule.runMaxMinutes must be 1-240');
  if (!whole(sc.wakeConfirmSec, 10, 3600)) p.push('schedule.wakeConfirmSec must be 10-3600');
  if (!whole(sc.inboxSettleMs, 100, 10000)) p.push('schedule.inboxSettleMs must be 100-10000');
  for (const k of ['defaultCatchUp', 'oneshotCatchUp']) if (!parseCatchUp(sc[k])) p.push(`schedule.${k} must be skip or once-within:<n>m|h|d`);
  return p;
}

function loadConfig() {
  const override = env.NOVA_HOST_CONFIG;
  if (override && !env.NOVA_LAUNCHER_STATE) throw new Error('NOVA_HOST_CONFIG is for a test state folder only');
  const cfgFile = override || join(HERE, 'host.json');
  const c = JSON.parse(readFileSync(cfgFile, 'utf8'));
  const problems = [];
  for (const k of ['tickSec', 'goneConfirmTicks', 'stuckMinutes', 'startGraceMinutes', 'holdMaxMinutes', 'waitingRealertMinutes']) if (!pos(c[k])) problems.push(`${k} must be a positive number`);
  for (const k of ['processTableAlertTicks', 'faultAlertTicks']) if (!Number.isInteger(c[k]) || c[k] < 1) problems.push(`${k} must be a whole number of ticks`);
  if (!Number.isInteger(c.launchInProgressAlertAnswers) || c.launchInProgressAlertAnswers < 1) problems.push('launchInProgressAlertAnswers must be a whole number of launcher answers');
  if (!Array.isArray(c.relaunchBackoffMinutes) || !c.relaunchBackoffMinutes.length || !c.relaunchBackoffMinutes.every(pos)) problems.push('relaunchBackoffMinutes must be a list of positive numbers');
  const a = c.alerts || {};
  for (const k of ['attempts', 'timeoutMs', 'retryLaterSec', 'maxAgeHours']) if (!pos(a[k])) problems.push(`alerts.${k} must be a positive number`);
  if (!Array.isArray(a.retryMs) || !a.retryMs.length || !a.retryMs.every(pos)) problems.push('alerts.retryMs must be a list of positive numbers');
  const t = c.telegramPoller || {};
  if (typeof t.enabled !== 'boolean' || !pos(t.graceMinutes) || !/^[A-Za-z0-9._-]+$/.test(platform.processName('bun', t.processName)) || !/^[A-Za-z0-9._@/-]+$/.test(t.commandLineIncludes || '')) problems.push('telegramPoller is incomplete');
  const m = c.missed || {};
  if (!pos(m.maxDays) || !Number.isInteger(m.maxNames) || m.maxNames < 1) problems.push('missed is incomplete');
  problems.push(...checkConfig(c.heartbeat));
  const r = c.restart || {};
  for (const k of ['requestMaxAgeMinutes', 'anchorMaxAgeMinutes', 'quietSec', 'waitMaxMinutes', 'exitTimeoutSec', 'exitEnterAgainSec', 'bootTimeoutMinutes', 'telegramGraceMinutes', 'lockLiveMinutes']) {
    if (!pos(r[k])) problems.push(`restart.${k} must be a positive number`);
  }
  if (typeof r.confirmTelegram !== 'boolean') problems.push('restart.confirmTelegram must be true or false');
  if (!Array.isArray(r.words) || !r.words.length || !r.words.every((w) => typeof w === 'string' && /^[a-z]{3,}$/.test(w))) problems.push('restart.words must be a list of lower-case words');
  if (!r.locks || typeof r.locks !== 'object' || !['consolidate', 'self-improve'].every((k) => typeof r.locks[k] === 'string' && r.locks[k])) problems.push('restart.locks must name the consolidate and self-improve lock files');
  if (pos(r.exitEnterAgainSec) && pos(r.exitTimeoutSec) && r.exitEnterAgainSec >= r.exitTimeoutSec) problems.push('restart.exitEnterAgainSec must be shorter than restart.exitTimeoutSec');
  problems.push(...scheduleProblems(c.schedule));
  if (problems.length) throw new Error(problems.join('; '));
  return c;
}

// The launcher's config, read every tick. One the host cannot use throws, and the tick's watch is a fault.
function loadLauncherConfig() {
  const l = JSON.parse(readFileSync(env.NOVA_HOST_LAUNCHER_CONFIG || join(REPO, 'ops', 'launcher.json'), 'utf8'));
  if (!l || typeof l.session !== 'string' || !['lockStaleSec', 'startTimeoutSec', 'wakeConfirmSec'].every((k) => pos(l[k]))) {
    throw new Error('ops/launcher.json is incomplete');
  }
  return { session: l.session, repoDir: REPO, lockStaleSec: l.lockStaleSec, runSec: l.startTimeoutSec + l.wakeConfirmSec + 120 };
}

const sessionDir = env.NOVA_HOST_SESSION_DIR || join(REPO, 'state', 'session');
const paths = {
  stateDir: env.NOVA_LAUNCHER_STATE || join(REPO, 'state', 'host'),
  stampDir: env.NOVA_SESSION_STAMP_DIR || join(sessionDir, 'stamps'),
  sessionsDir: platform.sessionsDir(env),
  sessionDir,
  busyDir: join(sessionDir, 'busy'),
};
// The three schedule files, the digest and the inbox record. In a test state folder none of the schedule files is read
// unless an override names it, and digest lines stay in the test folder.
const testWorld = !!env.NOVA_LAUNCHER_STATE;
paths.crons = env.NOVA_HOST_CRONS || (testWorld ? null : join(REPO, 'crons.json'));
paths.oneshots = env.NOVA_HOST_ONESHOTS || (testWorld ? null : join(REPO, 'ops', 'clock', 'oneshots.json'));
paths.config = env.NOVA_HOST_JOB_CONFIG || (testWorld ? null : join(REPO, 'ops', 'clock', 'config.json'));
paths.digestDir = env.NOVA_HOST_DIGEST_DIR || (testWorld ? paths.stateDir : join(REPO, 'state'));
paths.inbox = join(sessionDir, 'inbox.json');
const transcriptDir = () => env.NOVA_HOST_TRANSCRIPT_DIR || platform.transcriptDirFor(REPO);
// Set by --dry: the host ticks but never launches, types, wakes, sends or pings.
let DRY = false;
const file = (name) => join(paths.stateDir, name);

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

function writeAtomic(path, text) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  for (let i = 0; i < 5; i++) {
    try { renameSync(tmp, path); return; } catch { /* tried again, then written in place */ }
  }
  try { writeFileSync(path, text); } finally { try { unlinkSync(tmp); } catch { /* gone */ } }
}

const readJson = (path) => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };
const sizeOf = (path) => { try { return statSync(path).size; } catch { return 0; } };

let clockNow = () => Date.now();

// What has gone wrong in the host itself since its last health check (watchdog FAULTS codes), and what had at that
// check. Nothing that fails here stops a tick: it is noted, and selfCheck() tells the owner once it lasts.
const faults = new Set();
let lastFaults = new Set();
function fault(kind, event, e) {
  if (event && !lastFaults.has(kind) && !faults.has(kind)) log(event, { error: String((e && (e.code || e.message)) || e).slice(0, 200) });
  faults.add(kind);
}

// A log line that cannot be appended goes to stderr instead; the log never stops the host.
function log(event, extra = {}) {
  const line = `${JSON.stringify({ t: new Date(clockNow()).toISOString(), source: 'host', event, ...extra, ...(DRY ? { dry: true } : {}) })}\n`;
  try { appendFileSync(file('log.jsonl'), line); } catch {
    faults.add('log-write');
    try { process.stderr.write(line); } catch { /* nowhere left to say it */ }
  }
}

// The keys of every alert this host logged as queued: the proof that an outage, link or hold was told to the owner.
function provenKeys() {
  const out = new Set();
  let text = '';
  try { text = readFileSync(file('log.jsonl'), 'utf8'); } catch { return out; }
  for (const line of text.split('\n')) {
    if (!line.includes('"alert-queued"')) continue;
    try {
      const r = JSON.parse(line);
      if (r && r.source === 'host' && r.event === 'alert-queued' && typeof r.key === 'string') out.add(r.key);
    } catch { /* a torn line */ }
  }
  return out;
}

function loadState(now, cfg) {
  const raw = readJson(file('host-state.json'));
  let logText = '';
  try { logText = readFileSync(file('log.jsonl'), 'utf8'); } catch { /* no log: no restart is proven */ }
  const ledger = restartLedger(logText);
  const decided = scheduleLedger(logText);
  if (raw) {
    const proven = provenKeys();
    const clean = sanitize(raw, now, cfg, (k) => proven.has(k), (sid, at) => anchorStillThere(transcriptDir(), sid, at, cfg.restart.words), ledger, decided);
    if (clean) {
      if (clean.changed.length) log('state-clamped', { fields: clean.changed.slice(0, 20) });
      // A restart it would not resume is ended in the log, so no later state can bring it back.
      const was = raw.restart && typeof raw.restart === 'object' ? raw.restart : null;
      if (was && was.phase && !clean.state.restart.phase && typeof was.id === 'string' && /^[0-9a-f-]{36}$/.test(was.id)) log('restart-dropped', { id: was.id });
      return clean.state;
    }
  }
  const fresh = freshState();
  // A lost host-state.json frees no used word and silences no refusal: the log still says what they were.
  fresh.restart = sanitizeRestart(null, now, cfg, undefined, ledger);
  // Nor does it replay a slot or a one-shot: the log says what the schedule decided.
  fresh.schedule = sanitizeSchedule(null, now, decided);
  // A first run starts after the stops already in the launcher's queue: they were before this host's time.
  fresh.alertsCursor = sizeOf(file('alerts.jsonl'));
  if (raw) log('state-reset');
  return fresh;
}

// A save that fails leaves the host working from memory; it is a fault, never a stop.
function saveState(s) {
  try { writeAtomic(file('host-state.json'), `${JSON.stringify(s)}\n`); } catch (e) { fault('state-write', 'state-save-failed', e); }
}

// ---------------------------------------------------------------------------
// One host at a time
// ---------------------------------------------------------------------------

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  return platform.processAlive(pid);
}

// The lock is taken over when its holder is gone or has not beaten for a minute (a hung host, or a pid reused
// after a restart).
function takeLock() {
  const path = file('host.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, 'wx');
      writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      closeSync(fd);
      return { ok: true };
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
      const holder = readJson(path);
      const beat = readJson(file('host.json'));
      const fresh = !!beat && holder && beat.pid === holder.pid && Date.now() - Number(beat.beatAt) < STALE_BEAT_MS;
      if (holder && holder.pid !== process.pid && pidAlive(holder.pid) && fresh) return { ok: false, pid: holder.pid };
      if (holder) log('lock-taken-over', { from: holder.pid });
      try { unlinkSync(path); } catch { /* raced */ }
    }
  }
  return { ok: false, pid: null };
}

const ownsLock = () => { const h = readJson(file('host.lock')); return !!h && h.pid === process.pid; };

// The watchdog's write probes (watchdog.mjs canWrite) that a host which died mid-probe left in the stamps folder. Only
// one host runs at a time, so any probe file but this process's own is a dead host's.
function sweepProbes() {
  let names = [];
  try { names = readdirSync(paths.stampDir); } catch { return; }
  let count = 0;
  for (const n of names) {
    const m = /^\.host-probe-(\d+)\.tmp$/.exec(n);
    if (!m || Number(m[1]) === process.pid) continue;
    try { unlinkSync(join(paths.stampDir, n)); count += 1; } catch { /* gone, or not ours to remove */ }
  }
  if (count) log('probes-swept', { count });
}
function releaseLock() { if (ownsLock()) { try { unlinkSync(file('host.lock')); } catch { /* gone */ } } }

const startedAt = Date.now();
let lastStatus = null;
let lastTickAt = null;
let lastTickOk = null;
let lastGoodTickAt = null;
function beat() {
  try {
    writeAtomic(file('host.json'), `${JSON.stringify({ pid: process.pid, startedAt, tickAt: lastTickAt, lastTickOk, lastGoodTickAt, beatAt: Date.now(), status: lastStatus, ping: pingStatus(), ...(DRY ? { dry: true } : {}) })}\n`);
  } catch (e) { fault('beat-write', 'beat-failed', e); }
}

// ---------------------------------------------------------------------------
// The dead-man ping
// ---------------------------------------------------------------------------

// The ping's memory, for this process only. A failing streak is logged when it starts, then at most once a period,
// and once when it ends, with when it began and how many rounds failed.
const ping = { inFlight: null, nextAt: 0, configured: null, problem: null, lastOkAt: null, failingSince: null, failedRounds: 0, lastFailLogAt: null };
const pingStatus = () => ({ configured: ping.configured, lastOkAt: ping.lastOkAt, failingSince: ping.failingSince, problem: ping.problem });

// Starts a ping round when one is due and none is in flight, and returns it (or null). Never throws, and nothing
// waits on it but --once, after its tick.
//
// The next round is due a period (or retryLaterSec) after this one began, less one tick: a ping goes only on a tick,
// so a round due on the mark itself would go on the tick after it, up to a tick and a reply late, and the check
// would show late for part of every period. Timed this way, no gap between pings is longer than the period plus one
// tick's own run time.
function startPing(h, tickSec) {
  if (DRY) return null;
  if (ping.inFlight) return ping.inFlight;
  const now = clockNow();
  if (now < ping.nextAt) return null;
  const dueIn = (sec) => now + Math.max(0, sec - tickSec) * 1000;
  const target = pingTarget(env, REPO);
  if (!target.url) {
    // Read again on the next clean tick, so a URL saved later is used without a restart.
    if (ping.problem !== target.problem) log('ping-unconfigured', { why: target.problem });
    ping.configured = false;
    ping.problem = target.problem;
    return null;
  }
  ping.configured = true;
  ping.problem = null;
  ping.inFlight = pingRound(target, h).then((r) => {
    const at = clockNow();
    if (r.ok) {
      if (ping.failingSince !== null) log('ping-ok', { failedSince: ping.failingSince, rounds: ping.failedRounds });
      else if (ping.lastOkAt === null) log('ping-ok', {});
      ping.lastOkAt = at;
      ping.failingSince = null;
      ping.failedRounds = 0;
      ping.lastFailLogAt = null;
      ping.nextAt = dueIn(h.periodSec);
      return;
    }
    if (ping.failingSince === null) ping.failingSince = now;
    ping.failedRounds += 1;
    if (ping.lastFailLogAt === null || at - ping.lastFailLogAt >= h.periodSec * 1000) {
      log(r.refused ? 'ping-refused' : 'ping-failed', { attempts: r.attempts, rounds: ping.failedRounds, ...(r.status ? { status: r.status } : { error: r.error }) });
      ping.lastFailLogAt = at;
    }
    // A refusal will not mend in a minute: the next round waits the period.
    ping.nextAt = dueIn(r.refused ? h.periodSec : h.retryLaterSec);
  }).catch(() => { /* pingRound never throws, and a log that fails has gone to stderr */ })
    .finally(() => { ping.inFlight = null; });
  return ping.inFlight;
}

// ---------------------------------------------------------------------------
// The launcher
// ---------------------------------------------------------------------------

function runLauncher(runSec) {
  // A dry run never launches: the outcome is a failure the watchdog backs off from, as for a launcher that failed.
  if (DRY) { log('relaunch-skipped', { why: 'dry' }); return Promise.resolve({ code: null, result: null }); }
  const stand = env.NOVA_HOST_LAUNCHER;
  const script = stand && /\.mjs$/i.test(stand) ? stand : join(REPO, 'ops', 'launcher.mjs');
  return new Promise((done) => {
    const child = spawn(process.execPath, [script], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
    child.stderr.resume();
    const timer = setTimeout(() => child.kill(), runSec * 1000);
    child.on('close', (code) => {
      clearTimeout(timer);
      let result = null;
      try { result = JSON.parse(out.trim().split('\n').pop()); } catch { /* reported as launcher-failed */ }
      done({ code, result });
    });
  });
}

// ---------------------------------------------------------------------------
// The clock's hands
// ---------------------------------------------------------------------------

const readText = (path) => { try { return readFileSync(path, 'utf8'); } catch { return null; } };

function scheduleIo(cfg, obs, launcher, now) {
  const muxBin = platform.muxBin(env);
  return {
    now, cfg, dry: DRY,
    paths: { crons: paths.crons, oneshots: paths.oneshots, config: paths.config, inbox: paths.inbox, busyDir: paths.busyDir, stateDir: paths.stateDir },
    log,
    digest: (line) => { if (!appendDigest(paths.digestDir, line, new Date(now))) log('digest-failed'); },
    readText,
    writeText: (path, text) => { try { writeAtomic(path, text); } catch (e) { fault('state-write', 'schedule-save-failed', e); } },
    capture: () => capturePane(launcher.session),
    keys: (args) => sendKeys(launcher.session, args),
    panePid: () => panePid(muxBin, launcher.session),
    stillUp: (pid) => stillRunning(env, pid),
  };
}

// ---------------------------------------------------------------------------
// One tick
// ---------------------------------------------------------------------------

// Each action is caught on its own, so one that throws costs only itself: the state the decision made, and a
// relaunch already run, are kept.
async function apply(state, actions, cfg, now) {
  let s = state;
  for (const a of actions) {
    try { s = await applyOne(s, a, cfg, now); } catch (e) { fault('tick', 'action-failed', e); }
  }
  return s;
}

async function applyOne(state, a, cfg, now) {
  let s = state;
  if (a.type === 'log') {
    const { type, event, ...rest } = a;
    log(event, rest);
  } else if (a.type === 'clear-hold') {
    try { unlinkSync(file('hold.json')); } catch { /* already gone */ }
  } else if (a.type === 'alert') {
    const params = { ...a.params };
    if (a.template === 'back') {
      let missed = [];
      if (params.from !== null) {
        // A broken manifest costs the list of missed runs, never the message.
        try {
          const manifest = readJson(env.NOVA_HOST_CRONS || join(REPO, 'crons.json'));
          missed = missedRuns(manifest, params.from, params.to, { maxDays: cfg.missed.maxDays })
            .filter((m) => /^[a-z0-9][a-z0-9-]{0,63}$/.test(m.name));
        } catch { log('missed-unread'); }
      }
      params.missed = missed;
      params.maxNames = cfg.missed.maxNames;
      log('missed', { from: params.from, to: params.to, runs: missed });
    }
    queue(s, a.template, params, now);
    log('alert-queued', { template: a.template, ...(params.reason ? { reason: params.reason } : {}), ...(a.key ? { key: a.key } : {}) });
  } else if (a.type === 'relaunch') {
    const l = loadLauncherConfig();
    log('relaunch-started', { attempt: (s.nova.outage ? s.nova.outage.attempts : 0) + 1 });
    saveState(s);
    const { code, result } = await runLauncher(l.runSec);
    const outcome = result && typeof result.outcome === 'string' ? result.outcome : null;
    log('relaunch-result', { outcome, exit: code, ...(result && result.reason ? { reason: result.reason } : {}) });
    const after = afterLaunch(s, result, clockNow(), cfg);
    s = await apply(after.state, after.actions, cfg, clockNow());
  }
  return s;
}

// Stops the launcher queued since the cursor. A shrunk file starts again from its top.
function takeLauncherAlerts(state) {
  const path = file('alerts.jsonl');
  const size = sizeOf(path);
  if (size < state.alertsCursor) state.alertsCursor = 0;
  if (size === state.alertsCursor) return [];
  const fd = openSync(path, 'r');
  const buf = Buffer.alloc(size - state.alertsCursor);
  try { readSync(fd, buf, 0, buf.length, state.alertsCursor); } finally { closeSync(fd); }
  const text = buf.toString('utf8');
  const end = text.lastIndexOf('\n') + 1;
  state.alertsCursor += Buffer.byteLength(text.slice(0, end));
  return text.slice(0, end).split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .filter((r) => r && r.source === 'launcher' && typeof r.reason === 'string');
}

function capturePane(session) {
  const r = platform.muxRun(['capture-pane', '-p', '-t', session], { env });
  return r.status === 0 ? String(r.stdout || '').replace(/\r\n/g, '\n') : null;
}

// Keys for the pane. A dry run types nothing: every key is refused, so nothing that needs one goes ahead.
function sendKeys(session, args) {
  if (DRY) return false;
  const r = platform.muxRun(['send-keys', '-t', session, ...args], { env });
  return r.status === 0;
}

// The restart handler's hands: everything restart.mjs may do to the world goes through here.
function restartIo(cfg, live, launcher, now) {
  const muxBin = platform.muxBin(env);
  return {
    now, clockNow, cfg,
    paths: { sessionDir: paths.sessionDir, busyDir: paths.busyDir, transcriptDir: transcriptDir() },
    roots: { repo: REPO, home: homedir() },
    log,
    alert: (template, params) => { queue(live.state, template, params, now); log('alert-queued', { template, ...(params.reason ? { reason: params.reason } : {}) }); },
    keys: (args) => sendKeys(launcher.session, args),
    capture: () => capturePane(launcher.session),
    panePid: () => panePid(muxBin, launcher.session),
    stillUp: (pid) => stillRunning(env, pid),
    launch: async () => (await runLauncher(launcher.runSec)).result,
    afterLaunch: (state, result) => afterLaunch(state, result, clockNow(), cfg),
    save: saveState,
  };
}

// live.state is the host's memory, updated as each step finishes, so a step that throws costs only itself: the
// steps after it, the health check and the delivery still run, and nothing is read back from disk.
async function tick(cfg, live) {
  const now = clockNow();
  let obs = null;
  let launcher = null;
  try {
    launcher = loadLauncherConfig();
    obs = observe({ now, cfg, launcher, paths, muxBin: platform.muxBin(env), env });
    const d = decide(obs, live.state, cfg);
    live.state = await apply(d.state, d.actions, cfg, now);
  } catch (e) { fault('tick', 'tick-failed', e); }
  // A restart on the owner's word, judged from the same look at her as the watchdog's.
  try {
    if (obs) {
      const after = await restartTick(live.state, { ...obs, status: live.state.nova.status }, restartIo(cfg, live, launcher, now));
      if (after) live.state = await apply(after.state, after.actions, cfg, clockNow());
    }
  } catch (e) { fault('tick', 'tick-failed', e); }
  try {
    for (const r of takeLauncherAlerts(live.state)) {
      log('launcher-alert-seen', { reason: r.reason });
      const la = launcherAlert(live.state, r.reason, clockNow());
      live.state = await apply(la.state, la.actions, cfg, clockNow());
    }
  } catch (e) { fault('tick', 'tick-failed', e); }
  // The clock: the schedule files read again, due slots decided, and her wakes, from the same look at her.
  try {
    if (obs) await scheduleTick(live.state, obs, scheduleIo(cfg, obs, launcher, now));
  } catch (e) { fault('tick', 'tick-failed', e); }
  // What failed since the last check: this tick's steps, and the last tick's final save and the beats between.
  const seen = new Set(faults);
  faults.clear();
  try {
    const sc = selfCheck(live.state, [...seen], now, cfg);
    live.state = await apply(sc.state, sc.actions, cfg, now);
  } catch (e) { fault('tick', 'tick-failed', e); }
  lastFaults = seen;
  saveState(live.state);
  // A dry run sends nothing: the outbox keeps what is queued, and each message ages out as one that never got through.
  if (!DRY) await deliver(live.state, { now: clockNow(), env, cfg: cfg.alerts, log });
  saveState(live.state);
  lastStatus = live.state.nova.status;
  lastTickAt = now;
  lastTickOk = seen.size === 0 && faults.size === 0;
  if (lastTickOk) lastGoodTickAt = now;
  for (const k of faults) lastFaults.add(k);
  if (lastTickOk) startPing(cfg.heartbeat, cfg.tickSec);
  return live.state;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function print(o) { process.stdout.write(`${JSON.stringify(o)}\n`); }

// --schedule: what the host runs, from the files as they stand: every enabled job in the manifest, with its next slot
// and catch-up rule, and the one-shots. Nothing is logged, told or written.
function scheduleView(cfg) {
  const now = Date.now();
  const src = sources(freshSchedule(), { now, cfg, paths: { crons: paths.crons, oneshots: paths.oneshots, config: paths.config, stateDir: paths.stateDir }, readText }, { quiet: true });
  const all = src.manifest ? src.manifest.jobs : [];
  const beat = readJson(file('host.json'));
  return {
    outcome: 'schedule',
    enabled: cfg.schedule.enabled,
    hostRunning: !!beat && pidAlive(beat.pid) && now - Number(beat.beatAt) < STALE_BEAT_MS,
    ...(beat && beat.dry === true ? { hostDry: true } : {}),
    files: src.status,
    problems: src.problems,
    jobs: all.map((j) => ({ name: j.name, catchUp: j.catchUp.rule, next: (() => { const t = nextSlot(j.cronObj, now); return t === null ? null : new Date(t).toISOString(); })() })),
    oneshots: src.oneshots ? src.oneshots.items.map((o) => ({ name: o.name, at: new Date(o.at).toISOString(), catchUp: o.catchUp.rule })) : [],
  };
}

async function main() {
  let args;
  let cfg;
  try {
    args = parseArgs(process.argv.slice(2));
    platform.assertSupported();
    cfg = loadConfig();
    DRY = args.dry;
    apiBase(env);
    pingOverrides(env);
  } catch (e) {
    print({ outcome: 'refused', problems: [e.message] });
    return 1;
  }
  if (args.schedule) { print(scheduleView(cfg)); return 0; }
  mkdirSync(paths.stateDir, { recursive: true });
  if (args.once && env.NOVA_HOST_NOW) {
    const t = Date.parse(env.NOVA_HOST_NOW);
    if (!Number.isFinite(t)) { print({ outcome: 'refused', problems: ['NOVA_HOST_NOW is not a time'] }); return 1; }
    clockNow = () => t;
  }

  if (args.hold !== null) {
    if (args.hold > cfg.holdMaxMinutes) { print({ outcome: 'refused', problems: [`a hold is at most ${cfg.holdMaxMinutes} minutes`] }); return 1; }
    const setAt = Date.now();
    const until = setAt + args.hold * 60 * 1000;
    writeAtomic(file('hold.json'), `${JSON.stringify({ setAt, until })}\n`);
    log('hold-set', { until });
    print({ outcome: 'held', until: new Date(until).toISOString() });
    return 0;
  }
  if (args.ping) {
    const target = pingTarget(env, REPO);
    if (!target.url) { print({ outcome: 'ping-unconfigured', why: target.problem }); return 1; }
    const r = await pingRound(target, cfg.heartbeat);
    const detail = r.ok ? {} : (r.status ? { status: r.status } : { error: r.error });
    const outcome = r.ok ? 'pinged' : r.refused ? 'ping-refused' : 'ping-failed';
    log('ping-by-hand', { outcome, attempts: r.attempts, ...detail });
    print({ outcome, attempts: r.attempts, ...detail });
    return r.ok ? 0 : 1;
  }
  if (args.release) {
    try { unlinkSync(file('hold.json')); log('hold-released'); } catch { /* none set */ }
    print({ outcome: 'released' });
    return 0;
  }

  const lock = takeLock();
  if (!lock.ok) { print({ outcome: 'already-running', pid: lock.pid }); return 0; }
  // The host before this one: its last beat, so the log shows how long the host was away. A beat dated after now is
  // no beat.
  const before = readJson(file('host.json'));
  const lastBeatAt = before && Number.isFinite(before.beatAt) && before.beatAt > 0 && before.beatAt <= Date.now() ? before.beatAt : null;
  beat();
  const beater = setInterval(() => { if (ownsLock()) beat(); }, BEAT_MS);
  const stop = (why) => { log('host-stopped', { why }); releaseLock(); process.exit(0); };
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK']) process.on(sig, () => stop(sig));
  process.on('uncaughtException', (e) => {
    try { log('host-crashed', { error: String(e && e.message || e).slice(0, 200) }); } catch { /* the log itself failed */ }
    process.exit(70);
  });
  log('host-started', { pid: process.pid, once: args.once, os: platform.OS, ...(lastBeatAt !== null ? { lastBeatAt } : {}) });
  sweepProbes();

  if (args.once) {
    let state;
    try {
      state = await tick(cfg, { state: loadState(clockNow(), cfg) });
      if (ping.inFlight) await ping.inFlight;
    } finally { clearInterval(beater); beat(); releaseLock(); }
    print({ outcome: 'ticked', status: state.nova.status, outbox: state.outbox.length, ...(DRY ? { dry: true } : {}) });
    return 0;
  }

  const live = { state: loadState(clockNow(), cfg) };
  let aliveAt = null;
  for (;;) {
    if (!ownsLock()) { log('lock-lost'); clearInterval(beater); return 0; }
    // Never back to disk mid-run: what the host holds in memory is worth more than anything the session can write there.
    try { await tick(cfg, live); } catch (e) { fault('tick', 'tick-failed', e); }
    // One line an hour that says the host is running, so the log alone shows when it was not.
    if (aliveAt === null || clockNow() - aliveAt >= ALIVE_MS) { aliveAt = clockNow(); log('host-alive'); }
    if (ownsLock()) beat();
    await new Promise((r) => setTimeout(r, cfg.tickSec * 1000));
  }
}

process.exit(await main());
