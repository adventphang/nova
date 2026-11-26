#!/usr/bin/env node
// lock.mjs: the one implementation of Nova's lock convention (procedures/lock.md).
//
// Four locks, one predicate, one place. No procedure contains a lock path or a threshold
// number: they call this helper and branch on its exit code.
//
// The load-bearing idea (procedures/lock.md): a lock is abandoned only when the holder can be
// shown to be GONE. Liveness is proved by a HEARTBEAT written at each step boundary of
// the holding procedure: evidence of progress, not merely of existence. Age is the
// fallback used only when liveness cannot be established, never an override.
//
// Dual-surface: an importable API for the tests, an IS_ENTRYPOINT-guarded CLI for the
// procedures.
//
// Usage (CLI):
//   node state/hooks/lock.mjs acquire   --lock consolidate --owner memory-consolidate.md --command "nightly" [--step "s1"]
//   node state/hooks/lock.mjs heartbeat --lock consolidate --owner "<token from acquire>" --step "capture"
//   node state/hooks/lock.mjs heartbeat --lock consolidate --owner "<token>" --step "judge" --quiet-for 45
//   node state/hooks/lock.mjs release   --lock consolidate --owner "<token from acquire>"
//   node state/hooks/lock.mjs status    --lock consolidate
//
// Exit codes (the same 0/10/20 shape memory-health.mjs uses):
//   0  acquired / reclaimed / beat / released / not-live  -> proceed
//   10 busy: a LIVE holder                                -> stand off, write nothing
//   20 lost, or fault                                     -> stop, touch nothing, ⚠️
//
// Tunables:
//   NOVA_LOCKS_LOG       override the audit log path (tests only)
//   NOVA_STATE_DIR       override the state/ dir for every lock (tests only)
//   NOVA_LOCK_ALLOW_PATH set to '1' to allow --path on the CLI (tests only). Without it,
//                        --path is refused with a fault. The in-process API is unaffected;
//                        the gate is CLI-only.
//
// British English in prose/comments; American English in identifiers. Node built-ins only.

import {
  readFileSync, writeFileSync, openSync, closeSync, writeSync, unlinkSync,
  statSync, fstatSync, mkdirSync,
} from 'node:fs';
import { hostname } from 'node:os';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// True only when this file is the process entry point, NOT when imported for exports.
const IS_ENTRYPOINT =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

const HOOKS_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_STATE_DIR = dirname(HOOKS_DIR);                    // …/<repo>/state

// ---------------------------------------------------------------------------
// THRESHOLDS: the numbers, stated once, in the only place they exist.
// ---------------------------------------------------------------------------

// 15 minutes of heartbeat silence means abandoned. Shorter windows proved unsurvivable for
// real step boundaries; max_gap_ms exists to test the number against reality. One number
// for every lock; no per-lock special case.
export const ABANDON_HEARTBEAT_MS = 15 * 60 * 1000;

// The AGE fallback, used only when there is no usable heartbeat.
export const ABANDON_AGE_MS = 30 * 60 * 1000;

// A DECLARED QUIET WINDOW. A holder about to wait on work it cannot beat through (a
// subagent it dispatched, which may legitimately run past the 15 minutes) says so on that
// heartbeat: `--quiet-for <minutes>`. Until the window ends its silence is not abandonment;
// after it, the 15-minute rule applies again from that beat. The next beat ends the window.
// This is the ceiling on any one window, measured from the beat that declared it, so a holder
// that crashes inside one blocks the lock for at most this long. A recorded window past it
// counts for nothing.
export const QUIET_MAX_MS = 90 * 60 * 1000;

const STATE_DIR = process.env.NOVA_STATE_DIR || REPO_STATE_DIR;   // (tests only)

// The MAIN checkout's state/ dir, found through git's common dir, so a run in a worktree and a
// run in the live checkout address the SAME file. NOVA_STATE_DIR (tests only) wins. Resolved
// lazily and once. Falls back to this checkout's state/ when git cannot answer.
let mainStateDirCache = null;
function mainStateDir() {
  if (process.env.NOVA_STATE_DIR) return process.env.NOVA_STATE_DIR;
  if (mainStateDirCache) return mainStateDirCache;
  const r = spawnSync('git', ['-C', HOOKS_DIR, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' });
  const common = !r.error && r.status === 0 ? r.stdout.trim() : '';
  mainStateDirCache = common ? join(dirname(common), 'state') : REPO_STATE_DIR;
  return mainStateDirCache;
}

// Locks are addressed BY SYMBOL, never by path, so one convention stays one convention.
export const LOCKS = Object.freeze({
  // The nightly memory job and every memory-store write (/remember holds it for the write).
  consolidate: join(STATE_DIR, '.consolidate.lock'),
  // The Night loop (procedures/self-improve.md).
  'self-improve': join(STATE_DIR, '.self-improve.lock'),
  // One test-all run at a time, machine-wide: keyed to the main checkout's state/ (a getter, so
  // git is asked only when the symbol is used), and its events go to that checkout's locks.log.
  get 'test-all'() { return join(mainStateDir(), '.test-all.lock'); },
  // One ledger write at a time (ops/ledger/ledger.mjs), keyed to the main checkout like test-all,
  // so a worktree run and a live run share it. A write holds it for milliseconds.
  get ledger() { return join(mainStateDir(), '.ledger.lock'); },
});

// Read lazily so a test can redirect the log per case without reloading the module.
function defaultLogPath(lock) {
  if (process.env.NOVA_LOCKS_LOG) return process.env.NOVA_LOCKS_LOG;
  return join(lock === 'test-all' || lock === 'ledger' ? mainStateDir() : STATE_DIR, 'locks.log');
}

// ---------------------------------------------------------------------------
// Timestamps.
// ---------------------------------------------------------------------------

function parseTs(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const s = String(v).trim();
  if (!s) return null;
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

// A lock file that is not JSON (written by hand, or by an older tool) still gets the
// 30-minute age rule: scrape the first ISO-8601-looking timestamp out of its text rather
// than falling straight to mtime.
const ISO_RE = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/;
function scrapeTs(raw) {
  if (!raw) return null;
  const m = String(raw).match(ISO_RE);
  return m ? parseTs(m[0]) : null;
}

// ---------------------------------------------------------------------------
// readLockState — a PURE read. Never throws: a malformed lock is a classified state,
// not an exception.
// ---------------------------------------------------------------------------

export function readLockState(path) {
  const desc = {
    path,
    present: false,
    raw: null,
    parsed: null,
    malformed: false,
    mtimeMs: null,
    mtimeError: null,
    readError: null,
  };
  try {
    let raw;
    try {
      raw = readFileSync(path, 'utf8');
    } catch (e) {
      if (e && e.code === 'ENOENT') return desc;   // absent → free
      desc.present = true;
      desc.readError = (e && e.code) || 'EREAD';
    }
    if (raw !== undefined) {
      desc.present = true;
      desc.raw = raw;
      try {
        const j = JSON.parse(raw);
        if (j && typeof j === 'object' && !Array.isArray(j)) desc.parsed = j;
        else desc.malformed = true;
      } catch { desc.malformed = true; }
    }
    try {
      desc.mtimeMs = statSync(path).mtimeMs;
    } catch (e) {
      desc.mtimeMs = null;
      desc.mtimeError = (e && e.code) || 'ESTAT';
    }
  } catch (e) {
    desc.readError = desc.readError || ((e && e.code) || 'EREAD');
  }
  return desc;
}

// ---------------------------------------------------------------------------
// isAbandoned — THE PREDICATE. A pure function of a descriptor and a clock, returning
// the verdict AND which rule fired. `rule` is what makes state/locks.log falsifiable:
// a reclaim that should not have happened is diagnosable from the record alone.
//
// Returns { state, rule, silenceMs, thresholdMs, reason }
//   state: 'free' | 'live' | 'abandoned' | 'fault'
// ---------------------------------------------------------------------------

export function isAbandoned(desc, nowMs = Date.now(), opts = {}) {
  const heartbeatMs = Number.isFinite(opts.heartbeatMs) ? opts.heartbeatMs : ABANDON_HEARTBEAT_MS;
  const ageMs = Number.isFinite(opts.ageMs) ? opts.ageMs : ABANDON_AGE_MS;
  const out = (state, rule, silenceMs, thresholdMs, reason) =>
    ({ state, rule, silenceMs: silenceMs ?? null, thresholdMs: thresholdMs ?? null, reason: reason || '' });

  // Rule 1 — absent.
  if (!desc || !desc.present) return out('free', 'absent', null, null, 'no lock file');

  const p = desc.parsed && typeof desc.parsed === 'object' ? desc.parsed : null;
  const hbMs = p ? parseTs(p.heartbeat_at) : null;
  const rawCount = p ? Number(p.heartbeat_count) : NaN;
  const hbCount = Number.isFinite(rawCount) ? rawCount : 0;

  // Rule 2 — LIVENESS (primary). A heartbeat only counts once the holder has PROVED it
  // beats (heartbeat_count > 0). Keying on the mere presence of the field would judge a
  // holder that has not yet beaten at 15 minutes instead of 30, a lower trigger than the
  // age rule. See the never-beat rule below.
  // A future-dated heartbeat counts as FRESH: the safe direction (never clear a live holder).
  if (hbMs !== null && hbCount > 0) {
    const silenceMs = nowMs - hbMs;
    if (silenceMs > heartbeatMs) {
      // A declared quiet window, within the ceiling, keeps a silent holder live until it ends.
      const quietMs = parseTs(p.quiet_until);
      if (quietMs !== null && quietMs - hbMs <= QUIET_MAX_MS && nowMs <= quietMs) {
        return out('live', 'quiet', silenceMs, quietMs - hbMs, 'holder declared a quiet window that has not ended');
      }
      return out('abandoned', 'heartbeat', silenceMs, heartbeatMs, 'heartbeat silent past the threshold');
    }
    return out('live', 'heartbeat', silenceMs, heartbeatMs, 'holder is heartbeating');
  }

  // Rule 3 — NEVER-BEAT. The field is there but no beat has been proved, so the holder
  // is judged like one without the field: on acquired_at at 30 minutes, NOT 15.
  // Deliberate: a run that dies before its first beat blocks for 30 minutes. Do not "tidy" this to one number.
  if (hbMs !== null) {
    const acq = parseTs(p.acquired_at);
    if (acq !== null) {
      const silenceMs = nowMs - acq;
      if (silenceMs > ageMs) {
        return out('abandoned', 'never-beat', silenceMs, ageMs, 'acquired but never beat, past the age rule');
      }
      return out('live', 'never-beat', silenceMs, ageMs, 'acquired but not yet beating, within the age rule');
    }
    return mtimeRule(desc, nowMs, ageMs, out);
  }

  // Rule 4 — AGE fallback. No heartbeat field at all: JSON without it, or a non-JSON
  // lock with a scrapeable ISO timestamp.
  const acq = (p ? parseTs(p.acquired_at) : null) ?? scrapeTs(desc.raw);
  if (acq !== null) {
    const silenceMs = nowMs - acq;
    if (silenceMs > ageMs) {
      return out('abandoned', 'age', silenceMs, ageMs, 'no heartbeat field; older than the age rule');
    }
    return out('live', 'age', silenceMs, ageMs, 'no heartbeat field; younger than the age rule');
  }

  // Rules 5 and 6.
  return mtimeRule(desc, nowMs, ageMs, out);
}

function mtimeRule(desc, nowMs, ageMs, out) {
  // Rule 6 — mtime unreadable. FAULT ONLY. NEVER reclaim. Exit 20.
  // Reclaiming on zero evidence is the one shape that can clear a live heartbeating
  // holder, which this convention forbids outright.
  // An unreadable lock is a fault, not routine recovery, so it stops and reaches the
  // digest as ⚠️ rather than proceeding. Do not "simplify" this back into a reclaim.
  if (desc.mtimeMs === null || desc.mtimeMs === undefined) {
    return out('fault', 'mtime-unreadable', null, ageMs, 'lock has no usable timestamp and its mtime cannot be read');
  }
  // Rule 5 — no parseable timestamp: age fallback on the file's own mtime. Not
  // special-cased, not escalated.
  const silenceMs = nowMs - desc.mtimeMs;
  if (silenceMs > ageMs) {
    return out('abandoned', 'mtime', silenceMs, ageMs, 'no parseable timestamp; mtime older than the age rule');
  }
  return out('live', 'mtime', silenceMs, ageMs, 'no parseable timestamp; mtime younger than the age rule');
}

// ---------------------------------------------------------------------------
// The audit log — state/locks.log. JSON Lines, append-only, machine-only. Nobody is
// expected to read it; it exists so a reclaim is never unrecorded.
// Events: acquire, busy, reclaim, release, lost, fault. NOT logged: routine status
// reads, and per-heartbeat lines — the gap statistics ride in the lock file and are
// emitted once at release/reclaim, keeping the log to one or two lines per lifecycle.
// No rotation: a deliberate non-goal (note state/*.log would not match locks.log.1).
// ---------------------------------------------------------------------------

function logLine(event, fields) {
  return JSON.stringify({ ts: new Date().toISOString(), event, ...fields }) + '\n';
}

// Best-effort: a logging failure must never corrupt a lock operation. Used for every
// event EXCEPT reclaim, which is strict — see acquire().
function logEvent(logPath, event, fields) {
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    const fd = openSync(logPath, 'a');
    try { writeSync(fd, logLine(event, fields)); } finally { closeSync(fd); }
    return true;
  } catch { return false; }
}

// ---------------------------------------------------------------------------
// Path resolution — by symbol; --path is for tests only.
// ---------------------------------------------------------------------------

function resolveLockPath({ lock, path }) {
  if (path) return { ok: true, path: String(path) };
  if (!lock) return { ok: false, reason: 'no --lock symbol and no --path given' };
  if (!(lock in LOCKS)) {
    return { ok: false, reason: `unknown lock symbol '${lock}' — expected one of: ${Object.keys(LOCKS).join(', ')}` };
  }
  const p = LOCKS[lock];
  if (!p) return { ok: false, reason: `lock symbol '${lock}' is unavailable` };
  return { ok: true, path: p };
}

function faultResult(path, reason, extra = {}) {
  return { ok: false, status: 'fault', exitCode: 20, path: path || null, reason, ...extra };
}

// ---------------------------------------------------------------------------
// acquire — CREATE-EXCLUSIVE. No move-aside, no handover protocol.
//
// H1 (verified on this machine): fs.renameSync does NOT throw on an existing
// destination — it replaces silently. So exclusivity comes from openSync(path, 'wx')
// (O_CREAT|O_EXCL), which genuinely throws EEXIST. THERE IS NO renameSync IN THIS
// MODULE, and the suite asserts that.
// ---------------------------------------------------------------------------

export function acquire(opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const logPath = opts.logPath || defaultLogPath(opts.lock);
  const r = resolveLockPath(opts);
  if (!r.ok) return faultResult(null, r.reason);
  const path = r.path;

  const procedure = String(opts.owner || opts.procedure || 'unknown').trim() || 'unknown';
  // The OWNERSHIP TOKEN, minted once, here. Every later heartbeat and the release must
  // quote it VERBATIM: without it a run cannot discover it has been reclaimed, and the
  // exit-20 rule has no trigger.
  const owner = `${procedure}:${new Date(now).toISOString()}`;
  const record = {
    owner,
    host: hostname(),
    command: String(opts.command || procedure),
    acquired_at: new Date(now).toISOString(),
    heartbeat_at: new Date(now).toISOString(),
    step: String(opts.step || 'acquired'),
    heartbeat_count: 0,
    max_gap_ms: 0,
  };

  const tryCreate = () => {
    try {
      mkdirSync(dirname(path), { recursive: true });
      const fd = openSync(path, 'wx');
      try { writeSync(fd, JSON.stringify(record, null, 2) + '\n'); } finally { closeSync(fd); }
      return { created: true };
    } catch (e) {
      if (e && e.code === 'EEXIST') return { created: false, exists: true };
      return { created: false, error: (e && e.code) || 'EWRITE', message: (e && e.message) || String(e) };
    }
  };

  const first = tryCreate();
  if (first.created) {
    logEvent(logPath, 'acquire', { lock: opts.lock || null, path, owner, command: record.command });
    return { ok: true, status: 'acquired', exitCode: 0, path, owner, rule: 'free' };
  }
  if (!first.exists) {
    logEvent(logPath, 'fault', { lock: opts.lock || null, path, owner: null, reason: first.error });
    return faultResult(path, `could not create the lock file (${first.error})`);
  }

  // A lock already exists — judge it.
  const desc = readLockState(path);
  const verdict = isAbandoned(desc, now, opts);

  if (verdict.state === 'fault') {
    logEvent(logPath, 'fault', { lock: opts.lock || null, path, rule: verdict.rule, reason: verdict.reason });
    return faultResult(path, verdict.reason, { rule: verdict.rule });
  }

  if (verdict.state === 'live') {
    // NEVER auto-clear a lock that is still live. Write NOTHING to it.
    const holder = desc.parsed ? desc.parsed.owner : null;
    // quietBusy: a caller that polls a busy lock logs the first refusal only.
    if (!opts.quietBusy) {
      logEvent(logPath, 'busy', {
        lock: opts.lock || null, path, holder: holder || null,
        rule: verdict.rule, silence_ms: verdict.silenceMs,
      });
    }
    return {
      ok: false, status: 'busy', exitCode: 10, path, owner: null,
      rule: verdict.rule, holder: holder || null, silenceMs: verdict.silenceMs,
      reason: 'a live holder has this lock',
    };
  }

  // ---- RECLAIM ----------------------------------------------------------
  // A reclaim is NEVER unrecorded. Open the log append handle FIRST and hold it
  // for the whole critical section — an unrecordable reclaim is a REFUSED reclaim.
  //
  // Verified on Windows during the build: openSync(<a directory>, 'a') SUCCEEDS and the
  // failure only surfaces at the first writeSync (EISDIR). A handle that opens but
  // cannot be written is exactly as unrecordable as one that never opened, so the
  // handle is checked with fstat before anything is destroyed.
  let logFd = null;
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    logFd = openSync(logPath, 'a');
    if (!fstatSync(logFd).isFile()) {
      closeSync(logFd);
      return faultResult(path, `${logPath} is not a writable file, so the reclaim is refused`, { rule: verdict.rule });
    }
  } catch (e) {
    if (logFd !== null) { try { closeSync(logFd); } catch { /* nothing left to do */ } }
    return faultResult(path, `cannot open ${logPath} to record a reclaim, so the reclaim is refused (${(e && e.code) || 'EOPEN'})`, { rule: verdict.rule });
  }

  // Best-effort note for the race/abort branches — these are NOT reclaims, so the
  // "never unrecorded" duty does not bind them, and a logging failure must never
  // corrupt a lock operation.
  const note = (event, fields) => {
    try { writeSync(logFd, logLine(event, fields)); return true; } catch { return false; }
  };

  try {
    // Byte re-check. ABSENCE is the actual shape of the race and is treated as
    // "someone else acted → busy" — never as an error, never as a green light.
    const again = readLockState(path);
    if (!again.present || again.raw !== desc.raw) {
      note('busy', {
        lock: opts.lock || null, path, rule: verdict.rule,
        reason: again.present ? 'lock changed under us during reclaim' : 'lock vanished under us during reclaim',
      });
      return {
        ok: false, status: 'busy', exitCode: 10, path, owner: null, rule: verdict.rule,
        reason: 'another agent acted on this lock first',
      };
    }

    try { unlinkSync(path); } catch (e) {
      if (e && e.code === 'ENOENT') {
        note('busy', { lock: opts.lock || null, path, rule: verdict.rule, reason: 'lock vanished before unlink' });
        return { ok: false, status: 'busy', exitCode: 10, path, owner: null, rule: verdict.rule, reason: 'another agent acted on this lock first' };
      }
      note('fault', { lock: opts.lock || null, path, rule: verdict.rule, reason: (e && e.code) || 'EUNLINK' });
      return faultResult(path, `could not remove the abandoned lock (${(e && e.code) || 'EUNLINK'})`, { rule: verdict.rule });
    }

    const second = tryCreate();
    if (!second.created) {
      // A second EEXIST means we LOST a concurrent reclaim. Busy, not fault.
      if (second.exists) {
        note('busy', { lock: opts.lock || null, path, rule: verdict.rule, reason: 'lost a concurrent reclaim' });
        return { ok: false, status: 'busy', exitCode: 10, path, owner: null, rule: verdict.rule, reason: 'another agent reclaimed this lock first' };
      }
      note('fault', { lock: opts.lock || null, path, rule: verdict.rule, reason: second.error });
      return faultResult(path, `could not re-create the lock after reclaim (${second.error})`, { rule: verdict.rule });
    }

    const prev = desc.parsed || {};
    try {
      writeSync(logFd, logLine('reclaim', {
        lock: opts.lock || null,
        path,
        previous_owner: prev.owner ?? null,
        previous_command: prev.command ?? null,
        previous_acquired_at: prev.acquired_at ?? null,
        previous_heartbeat_at: prev.heartbeat_at ?? null,
        previous_heartbeat_count: prev.heartbeat_count ?? null,
        previous_max_gap_ms: prev.max_gap_ms ?? null,
        previous_step: prev.step ?? null,
        silence_ms: verdict.silenceMs,
        threshold_ms: verdict.thresholdMs,
        rule: verdict.rule,
        new_owner: owner,
      }));
    } catch (e) {
      // The fstat guard above makes this very unlikely (a full disk, a revoked handle).
      // The "never unrecorded" rule binds here: an unrecordable reclaim is a REFUSED reclaim, so we give the
      // lock straight back rather than proceed. Residual, stated honestly: the previous
      // holder's file is already gone — but it was ABANDONED by construction, so no live
      // holder loses anything, and we claim nothing.
      try { unlinkSync(path); } catch { /* nothing left to do */ }
      return faultResult(path, `the reclaim could not be recorded (${(e && e.code) || 'EWRITE'}), so it was refused`, { rule: verdict.rule });
    }
    return {
      ok: true, status: 'reclaimed', exitCode: 0, path, owner,
      rule: verdict.rule, silenceMs: verdict.silenceMs,
      previousOwner: prev.owner ?? null,
    };
  } finally {
    try { closeSync(logFd); } catch { /* nothing left to do */ }
  }
}

// ---------------------------------------------------------------------------
// heartbeat — OWNER-CHECKED. Written at STEP BOUNDARIES only, never on a timer
// (a timer proves existence, a step boundary proves PROGRESS).
// On mismatch or a missing file it returns `lost` and MODIFIES NOTHING.
// ---------------------------------------------------------------------------

export function heartbeat(opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const logPath = opts.logPath || defaultLogPath(opts.lock);
  const r = resolveLockPath(opts);
  if (!r.ok) return faultResult(null, r.reason);
  const path = r.path;
  const owner = String(opts.owner || '');
  if (!owner) return faultResult(path, 'heartbeat needs the owner token minted by acquire');

  // --quiet-for: whole or fractional minutes, above 0 and within the ceiling. A bad value is a
  // fault and writes nothing, so a typo never silently leaves the 15-minute rule in force.
  let quietMs = null;
  if (opts.quietFor !== undefined && opts.quietFor !== null) {
    const m = Number(opts.quietFor);
    if (!Number.isFinite(m) || m <= 0 || m * 60 * 1000 > QUIET_MAX_MS) {
      return faultResult(path, `--quiet-for takes minutes, above 0 and at most ${QUIET_MAX_MS / 60000}`);
    }
    quietMs = m * 60 * 1000;
  }

  const desc = readLockState(path);
  if (!desc.present || !desc.parsed || desc.parsed.owner !== owner) {
    logEvent(logPath, 'lost', {
      lock: opts.lock || null, path, owner,
      at: 'heartbeat',
      holder: desc.parsed ? (desc.parsed.owner ?? null) : null,
      reason: desc.present ? 'the lock is held by someone else' : 'the lock is gone',
    });
    return {
      ok: false, status: 'lost', exitCode: 20, path, owner,
      reason: desc.present ? 'this lock is no longer ours' : 'this lock no longer exists',
    };
  }

  const rec = desc.parsed;
  const prevMs = parseTs(rec.heartbeat_at) ?? parseTs(rec.acquired_at) ?? now;
  const gap = Math.max(0, now - prevMs);
  const prevMax = Number.isFinite(Number(rec.max_gap_ms)) ? Number(rec.max_gap_ms) : 0;
  const prevCount = Number.isFinite(Number(rec.heartbeat_count)) ? Number(rec.heartbeat_count) : 0;

  const next = {
    ...rec,
    heartbeat_at: new Date(now).toISOString(),
    heartbeat_count: prevCount + 1,
    max_gap_ms: Math.max(prevMax, gap),               // the gap evidence, carried in-file
    step: opts.step !== undefined && opts.step !== null ? String(opts.step) : (rec.step ?? null),
    // Each beat sets or ends the quiet window: it lasts only until the next beat.
    quiet_until: quietMs === null ? null : new Date(now + quietMs).toISOString(),
  };
  try {
    writeFileSync(path, JSON.stringify(next, null, 2) + '\n');
  } catch (e) {
    logEvent(logPath, 'fault', { lock: opts.lock || null, path, owner, at: 'heartbeat', reason: (e && e.code) || 'EWRITE' });
    return faultResult(path, `could not write the heartbeat (${(e && e.code) || 'EWRITE'})`);
  }
  // Deliberately NOT logged — one or two lines per lifecycle, not one per step.
  return {
    ok: true, status: 'beat', exitCode: 0, path, owner,
    heartbeatCount: next.heartbeat_count, gapMs: gap, maxGapMs: next.max_gap_ms,
  };
}

// ---------------------------------------------------------------------------
// release — OWNER-CHECKED; unlinks only its OWN lock. A foreign owner or a missing
// file returns `lost`, not silent success: a missing lock at release time means the
// never-clear-a-live-holder invariant was violated and we want the record. LOUD OVER IDEMPOTENT, deliberately.
//
// But release-time `lost` is NOT an aborted run — by then the commit has landed. The
// wording differs from the generic exit-20 branch; see procedures/lock.md.
// ---------------------------------------------------------------------------

export function release(opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const logPath = opts.logPath || defaultLogPath(opts.lock);
  const r = resolveLockPath(opts);
  if (!r.ok) return faultResult(null, r.reason);
  const path = r.path;
  const owner = String(opts.owner || '');
  if (!owner) return faultResult(path, 'release needs the owner token minted by acquire');

  const desc = readLockState(path);
  if (!desc.present || !desc.parsed || desc.parsed.owner !== owner) {
    logEvent(logPath, 'lost', {
      lock: opts.lock || null, path, owner,
      at: 'release',
      holder: desc.parsed ? (desc.parsed.owner ?? null) : null,
      reason: desc.present ? 'the lock is held by someone else' : 'the lock is gone',
    });
    return {
      ok: false, status: 'lost', exitCode: 20, path, owner, at: 'release',
      reason: desc.present
        ? 'the lock was not ours at release time'
        : 'the lock was already gone at release time',
    };
  }

  const rec = desc.parsed;
  try { unlinkSync(path); } catch (e) {
    logEvent(logPath, 'fault', { lock: opts.lock || null, path, owner, at: 'release', reason: (e && e.code) || 'EUNLINK' });
    return faultResult(path, `could not remove our own lock (${(e && e.code) || 'EUNLINK'})`);
  }
  const acq = parseTs(rec.acquired_at);
  logEvent(logPath, 'release', {
    lock: opts.lock || null, path, owner,
    command: rec.command ?? null,
    heartbeat_count: rec.heartbeat_count ?? null,
    max_gap_ms: rec.max_gap_ms ?? null,               // the gap evidence, emitted once
    held_ms: acq === null ? null : Math.max(0, now - acq),
    last_step: rec.step ?? null,
  });
  return { ok: true, status: 'released', exitCode: 0, path, owner, maxGapMs: rec.max_gap_ms ?? null };
}

// ---------------------------------------------------------------------------
// status — a PURE READ plus the predicate. ZERO WRITES: no lock write, no log append.
// A backup run must not be able to mutate a lock.
// ---------------------------------------------------------------------------

export function status(opts = {}) {
  const now = Number.isFinite(opts.now) ? opts.now : Date.now();
  const r = resolveLockPath(opts);
  if (!r.ok) return faultResult(null, r.reason);
  const path = r.path;
  const desc = readLockState(path);
  const verdict = isAbandoned(desc, now, opts);
  const holder = desc.parsed ? (desc.parsed.owner ?? null) : null;
  const exitCode = verdict.state === 'live' ? 10 : verdict.state === 'fault' ? 20 : 0;
  return {
    ok: verdict.state !== 'fault',
    status: verdict.state,
    exitCode,
    path,
    holder,
    rule: verdict.rule,
    silenceMs: verdict.silenceMs,
    thresholdMs: verdict.thresholdMs,
    reason: verdict.reason,
  };
}

// ---------------------------------------------------------------------------
// CLI.
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const out = { verb: null, lock: null, owner: null, command: null, step: null, path: null, quietFor: null };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--lock') out.lock = argv[++i] ?? null;
    else if (a.startsWith('--lock=')) out.lock = a.slice('--lock='.length);
    else if (a === '--owner') out.owner = argv[++i] ?? null;
    else if (a.startsWith('--owner=')) out.owner = a.slice('--owner='.length);
    else if (a === '--command') out.command = argv[++i] ?? null;
    else if (a.startsWith('--command=')) out.command = a.slice('--command='.length);
    else if (a === '--step') out.step = argv[++i] ?? null;
    else if (a.startsWith('--step=')) out.step = a.slice('--step='.length);
    else if (a === '--quiet-for') out.quietFor = argv[++i] ?? '';
    else if (a.startsWith('--quiet-for=')) out.quietFor = a.slice('--quiet-for='.length);
    else if (a === '--path') out.path = argv[++i] ?? null;          // (tests only)
    else if (a.startsWith('--path=')) out.path = a.slice('--path='.length);
    else rest.push(a);
  }
  out.verb = rest[0] || null;
  return out;
}

const USAGE = [
  'usage: node state/hooks/lock.mjs <acquire|heartbeat|release|status> --lock <symbol> [--owner …] [--command …] [--step …] [--quiet-for <minutes>]',
  `  lock symbols: ${Object.keys(LOCKS).join(', ')}`,
  '  exit 0 = proceed · 10 = busy (a live holder) · 20 = lost or fault',
].join('\n');

function sentenceFor(verb, res) {
  const where = res.path ? ` (${res.path})` : '';
  switch (res.status) {
    case 'acquired': return `lock acquired${where}.`;
    case 'reclaimed': return `abandoned lock reclaimed${where} — previous holder ${res.previousOwner || 'unknown'}, silent ${Math.round((res.silenceMs || 0) / 1000)}s (rule: ${res.rule}).`;
    case 'beat': return `heartbeat ${res.heartbeatCount} recorded${where}.`;
    case 'released': return `lock released${where}.`;
    case 'busy': return `busy — a live holder has this lock${where}${res.holder ? `: ${res.holder}` : ''}. Stand off; write nothing.`;
    case 'live': return res.rule === 'quiet'
      ? `live — the holder declared a quiet window${where} (rule: quiet).`
      : `live — a holder is heartbeating${where} (rule: ${res.rule}).`;
    case 'free': return `free — no lock present${where}.`;
    case 'abandoned': return `not live — the lock is abandoned${where} (rule: ${res.rule}).`;
    case 'lost':
      return res.at === 'release'
        ? `the lock was not ours at release time${where} — the work itself is unaffected.`
        : `lock lost${where} — stop now, touch nothing, release nothing.`;
    default: return `fault${where}: ${res.reason || 'unknown'}.`;
  }
}

function main() {
  const a = parseArgs(process.argv.slice(2));
  if (!a.verb || ['-h', '--help', 'help'].includes(a.verb)) {
    process.stderr.write(USAGE + '\n');
    return 20;
  }
  const verbs = { acquire, heartbeat, release, status };
  const fn = verbs[a.verb];
  if (!fn) {
    process.stderr.write(`unknown verb '${a.verb}'.\n${USAGE}\n`);
    return 20;
  }
  // --path silently OUTRANKS --lock, so an unguarded one on the LIVE CLI is a way to
  // point a lock somewhere harmless while two writers work the real tree: corruption
  // by configuration accident. "(tests only)" by convention is not a guard.
  // Gated here, at the CLI boundary only: the in-process API keeps taking `path`,
  // which is how the suite drives every case into its own mkdtemp.
  if (a.path && process.env.NOVA_LOCK_ALLOW_PATH !== '1') {
    const reason = '--path is for tests only and is refused on the CLI unless ' +
                   'NOVA_LOCK_ALLOW_PATH=1 — name a lock by symbol instead';
    process.stdout.write(JSON.stringify({ verb: a.verb, status: 'fault', exitCode: 20, reason }) + '\n');
    process.stderr.write(`fault: ${reason}.\n`);
    return 20;
  }
  const res = fn(a);
  process.stdout.write(JSON.stringify({ verb: a.verb, ...res }) + '\n');
  process.stderr.write(sentenceFor(a.verb, res) + '\n');
  return Number.isFinite(res.exitCode) ? res.exitCode : 20;
}

// Runs ONLY as a CLI, never on import. A crash here is a FAULT (20), not a silent
// success — a lock helper must never fail open.
if (IS_ENTRYPOINT) {
  try {
    process.exit(main());
  } catch (err) {
    const reason = err && err.message ? err.message : String(err);
    process.stdout.write(JSON.stringify({ status: 'fault', exitCode: 20, reason }) + '\n');
    process.stderr.write(`lock helper fault: ${reason}\n`);
    process.exit(20);
  }
}
