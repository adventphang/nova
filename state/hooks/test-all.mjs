#!/usr/bin/env node
// test-all.mjs: the one command that runs every test in the repo.
//
// Suites are discovered by glob (state/hooks/*.test.mjs), so a new suite is picked up without anyone
// having to remember to list it.
//
// Stages:
//   0. A machine-wide mutex (the 'test-all' lock of lock.mjs, kept in the main checkout, so every
//      worktree and reviewer shares it): overlapping runs queue instead of starving each other, which
//      turns the timing suites red. Heartbeat after every job, release on every exit.
//      NOVA_TEST_NO_LOCK=1 skips it; a nested run (NOVA_TEST_ALL_HELD, set for children) skips it too.
//      A heartbeat that finds the mutex lost stops the run at once, exit 20, releasing nothing
//      (procedures/lock.md): another run may already hold it, and the two would starve each other.
//   0b. A private temp folder for the run: every child gets it as TEMP/TMP/TMPDIR, so what a suite
//      leaves behind is counted at the end (more than LEAK_MAX entries fails the run) and then
//      removed, whatever the suites did.
//   0c. A suite that outlives its time limit (SUITE_TIMEOUT_MS, default 10 min; env
//      NOVA_TEST_SUITE_TIMEOUT_MS, in ms) is killed with its whole process tree (the platform
//      module's killTree) and reported FAIL with its label. Mutation checks get their own, larger
//      limit (MUTATION_TIMEOUT_MS, default 30 min; env NOVA_TEST_MUTATION_TIMEOUT_MS). A root that
//      exits while a grandchild holds its pipe open is never killed by PID (the PID may be reused):
//      the job ends FAIL after a short grace and nothing is killed. The mutex is checked on a timer
//      (every 60 s; env NOVA_TEST_MUTEX_BEAT_MS) by a read-only ownership check, never a heartbeat (a
//      timer proves existence, not progress), so a lost mutex stops the run within a minute even
//      while one long suite is running. Heartbeats stay at job boundaries.
//   1. Suites run concurrently in a pool, longest first (measured times from the last run in
//      state/.test-all-timings.json, a static list before that). Each is mkdtemp-scoped, so none
//      shares temp state. Output is buffered per suite: a pass is one line, a failure prints whole.
//      Slow suites may run as SHARDS parallel slices (NOVA_TEST_SHARD="i/n").
//   1b. A quiet tail, after the pool drains. TIMING suites assert on clocks and waits, so they run
//      at most 2 at a time with the box otherwise idle. SERIAL suites (a shared port, lock or fixed
//      path) run alone, last.
//   2. Mutation checks (*.mutation-check.mjs) prove a suite is shown to catch the bug its module
//      guards against. Each costs a whole suite per mutant, so one runs only when a file it guards
//      differs from the merge-base with main (committed, staged, unstaged or untracked), or from
//      --since's commit, or its own script or test-all itself changed. What each guards is declared
//      in mutation-checks.mjs. Anything that stops git answering, or a --since ref that does not
//      resolve, runs every check. Two run at once; a check with none queued behind it takes every
//      mutant slot the other has left free.
//   3. The state guard: no suite or check may write the repo's real state/ (this checkout's, and
//      the main checkout's when that differs). Every path under it is listed before stage 1 and
//      again after stage 2; a new path fails the run ("state guard"), except test-all's own files
//      (STATE_OWN) and what the live session, its host and its cron jobs write while a run goes
//      (stateLive). Outside a live session (NOVA_LIVE unset) nothing else writes the memory event
//      log, so state/memory-events.jsonl growing during the run fails it too: the sign of a test
//      writing memory state. A suite that needs a live store runs in a copy
//      (memory-test-world.mjs liveRepo()). A nested run (NOVA_TEST_ALL_HELD) leaves the check to
//      the outer run.
//
// Run:  node state/hooks/test-all.mjs [--full] [--since=<ref>] [--verbose] [--jobs=N]
//   --full         run every mutation check (the weekly run).
//   --since=<ref>  choose mutation checks by the changes since <ref> (plus untracked files), not the
//                  whole branch's: a builder's own run after one fix.
//   --verbose      print the whole output of passing suites too.
//   --jobs=N       suites at once (default max(2, floor(cpus / 2)); env NOVA_TEST_JOBS). The suites are
//                  CPU-bound, so oversubscribing only makes every one slower and the clocked ones flaky.
// Final line: `test-all: <n> suites, <m> mutation checks: PASS|FAIL`.
// Exit 0 only if every suite and every mutation check that ran passes.

import { readdirSync, readFileSync, writeFileSync, renameSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { cpus, tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { killTree as platformKillTree, spawnOptionsForTree } from '../../ops/platform.mjs';
import { MUTATION_CHECKS, selectChecks } from './mutation-checks.mjs';
import { pool } from './mutation-lib.mjs';
import { acquire, heartbeat, release, status as lockStatus } from './lock.mjs';

const IS_ENTRYPOINT =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

const HERE = dirname(fileURLToPath(import.meta.url));

// Suites that start a slow process per case may run as N parallel shards of one file. Such a suite
// must honour NOVA_TEST_SHARD="i/n"; one that does not would simply run whole in every shard.
const SHARDS = {};

// Suites that share a port, a lock or a fixed path. They run one at a time, with nothing else
// running, after the parallel pool.
const SERIAL = [];

// Suites whose assertions depend on clocks and waits: they fail only when the machine is busy.
// They run after the pool has drained, at most TIMING_JOBS at a time.
const TIMING = [
  'launcher.test.mjs', 'launcher-smoke.test.mjs', 'heartbeat.test.mjs',
  'restart.test.mjs', 'memory-status.test.mjs',
];
const TIMING_JOBS = 2;

// Expected seconds per whole suite, used to start the longest first until a run has written real
// timings. Sharded suites are divided by their shards.
const STATIC_COST = {
  'memory-anchor.test.mjs': 90, 'detect.test.mjs': 63, 'host.test.mjs': 57, 'memory-authority.test.mjs': 52,
  'scrub.precision.test.mjs': 42, 'schedule.test.mjs': 37, 'inject-door.test.mjs': 28, 'inject.test.mjs': 25,
  'retain.test.mjs': 25, 'memory-lifecycle.test.mjs': 24, 'memory-health.test.mjs': 24, 'consolidate.test.mjs': 19,
  'garden-merges.test.mjs': 18,
};

const TIMINGS_FILE = join(HERE, '..', '.test-all-timings.json');   // gitignored

// The state guard (stage 3): test-all's own files in state/, and what a live session, its host and
// its cron jobs (crons.json, procedures/) write under state/ at any time, by top-level name: the
// code itself (hooks/), the host and session folders, the Telegram plugin's folder (photos land in
// telegram/inbox/), secrets, the ledger, watches, morning-brief markers, the digest, every log and
// lock, and the nightly memory job's and the Night loop's files.
const STATE_OWN = new Set(['.test-all.lock', '.test-all-timings.json', 'locks.log']);
const STATE_LIVE = new Set([
  'hooks', 'host', 'session', 'telegram', 'secrets', 'ledger', 'watches', 'morning-brief',
  'pending-digest.md', 'memory-events.jsonl', 'memory-missed.md', 'memory-garden.md', 'memory-review.md',
  'memory-review.archive.md', 'memory-verdicts.jsonl', 'memory-retire-queue.jsonl', 'memory-status.jsonl',
  'memory-capture-runs.jsonl', 'self-improve-requests.jsonl', 'self-improve-metrics.jsonl',
  'self-improve-lessons.jsonl', 'self-improve-carryover.jsonl',
]);
const STATE_LIVE_SHAPES = [
  /\.log$/, /^\.[\w-]+\.lock$/, /^\.memory-/, /^\.consolidate-deltas\./, /^\.self-improve-scan\./, /^\.night-loop-deferred-/,
];
const stateLive = (name) => STATE_LIVE.has(name) || STATE_LIVE_SHAPES.some((re) => re.test(name));
const EVENTS_LOG = 'memory-events.jsonl';

// Every path under each state folder, as `<folder>/<relative path>`, but STATE_OWN and stateLive.
function stateSnapshot(dirs) {
  const seen = new Set();
  const walk = (root, rel) => {
    let entries;
    try { entries = readdirSync(join(root, rel), { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (!rel && (STATE_OWN.has(e.name) || stateLive(e.name))) continue;
      seen.add(`${root}/${r}`);
      if (e.isDirectory()) walk(root, r);
    }
  };
  for (const d of dirs) walk(d, '');
  return seen;
}

const stateGained = (before, after) => [...after].filter((p) => !before.has(p)).sort();

// The memory event log's size in each state folder (0 when absent), and the logs that grew
// between two readings: only outside a live session, where nothing but a test writes it. A run
// is inside one when NOVA_LIVE is set, or when a state folder holds her live stamp
// (state/session/stamps/*.json, written by .claude/hooks/session-stamp.mjs: live true, not
// ended, touched within LIVE_STAMP_MAX_MS), as when the owner runs test-all beside her.
function eventsSize(dirs) {
  const out = new Map();
  for (const d of dirs) {
    let n = 0;
    try { n = statSync(join(d, EVENTS_LOG)).size; } catch { /* absent */ }
    out.set(`${d}/${EVENTS_LOG}`, n);
  }
  return out;
}
const LIVE_STAMP_MAX_MS = 24 * 3600 * 1000;
function liveSessionIn(dirs, now = Date.now()) {
  for (const d of dirs) {
    const stamps = join(d, 'session', 'stamps');
    let names = [];
    try { names = readdirSync(stamps).filter((n) => n.endsWith('.json')); } catch { continue; }
    for (const n of names) {
      let st = null;
      try { st = JSON.parse(readFileSync(join(stamps, n), 'utf8')); } catch { /* torn */ }
      if (st && st.live === true && st.state !== 'ended' && Number.isFinite(st.at) && now - st.at < LIVE_STAMP_MAX_MS) return true;
    }
  }
  return false;
}
function eventsGrew(before, after, env = process.env, dirs = []) {
  if ((env && env.NOVA_LIVE) || liveSessionIn(dirs)) return [];
  return [...after].filter(([p, n]) => n > (before.get(p) || 0)).map(([p]) => p).sort();
}

function stateDirs() {
  const dirs = [join(HERE, '..')];
  const r = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: HERE, encoding: 'utf8', windowsHide: true });
  const common = r.status === 0 ? r.stdout.trim() : '';
  if (common && /[\\/]\.git$/.test(common)) {
    const main = join(dirname(common), 'state');
    if (canonicalDir(main) !== canonicalDir(dirs[0])) dirs.push(main);
  }
  return dirs;
}
const canonicalDir = (p) => {
  const s = join(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? s.toLowerCase() : s;
};

// Entries a whole run may leave in its private temp folder before the run fails. A child killed
// outright (a timeout) skips its own exit sweep; a handful of those is not a leak.
const LEAK_MAX = 5;

// Longest one suite may run before test-all kills its process tree and fails it. Override with
// NOVA_TEST_SUITE_TIMEOUT_MS (ms).
const SUITE_TIMEOUT_MS = 10 * 60 * 1000;
// Longest one mutation check (a whole suite per mutant) may run; it leaves room for the slow ones on
// a busy box. Override with NOVA_TEST_MUTATION_TIMEOUT_MS (ms).
const MUTATION_TIMEOUT_MS = 30 * 60 * 1000;

// Exit code for a lost mutex (procedures/lock.md: 20 is "lost, or a fault").
const EXIT_LOST = 20;

// Default pool size: half the logical CPUs, never below 2.
const defaultJobs = (cpuCount = cpus().length) => Math.max(2, Math.floor(cpuCount / 2));

function readTimings() {
  try {
    const t = JSON.parse(readFileSync(TIMINGS_FILE, 'utf8'));
    return t && typeof t === 'object' && !Array.isArray(t) ? t : {};
  } catch { return {}; }
}

function writeTimings(results) {
  try {
    const old = readTimings();
    const next = { ...old };
    for (const r of results) {
      if (!r.ok || !r.label.includes('.test.mjs')) continue;
      next[r.label] = old[r.label] ? Math.round((old[r.label] + r.seconds) * 5) / 10 : Math.round(r.seconds * 10) / 10;
    }
    const tmp = `${TIMINGS_FILE}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(next, null, 1) + '\n');
    renameSync(tmp, TIMINGS_FILE);
  } catch { /* ordering is an optimisation; never fail a run over it */ }
}

// Longest expected first. Cost of a job: its measured time, else its static share, else 0.
function costOf(job, timings) {
  if (Number.isFinite(timings[job.label])) return timings[job.label];
  const base = STATIC_COST[job.suite] ?? 0;
  return base / (SHARDS[job.suite] ?? 1);
}
function orderLongestFirst(jobs, timings = {}) {
  return jobs.map((j, i) => ({ j, i, c: costOf(j, timings) }))
    .sort((a, b) => b.c - a.c || a.i - b.i).map((x) => x.j);
}

// ── the machine-wide mutex ─────────────────────────────────────────────────────────────────
// The 'test-all' lock symbol (lock.mjs, procedures/lock.md): one file in the main checkout's
// state/, so every worktree queues against every other. The wait is bounded by the helper's own
// rules, not by a number here: a holder that beats keeps the lock, and a dead one is reclaimed.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Returns a handle { beat, release }, null when skipped, or { unusable } on a lock fault (the
// run goes on without it).
async function takeMutex() {
  if (process.env.NOVA_TEST_NO_LOCK === '1' || process.env.NOVA_TEST_ALL_HELD) return null;
  const pollMs = Number.parseInt(process.env.NOVA_TEST_LOCK_POLL_MS ?? '', 10) || 5000;
  let announced = 0;
  for (;;) {
    // Only the first refusal of a wait reaches locks.log (quietBusy on the polls after it).
    const r = acquire({ lock: 'test-all', owner: 'test-all', command: `test-all (${process.cwd()})`, step: 'start', quietBusy: announced > 0 });
    if (r.exitCode === 0) {
      const owner = r.owner;
      let released = false;
      const beatMs = Number.parseInt(process.env.NOVA_TEST_MUTEX_BEAT_MS ?? '', 10) || 60000;
      let timer = null;
      // Lost (procedures/lock.md): stop now, touch nothing, release nothing. The lock may be another run's.
      const lostRun = (why) => {
        released = true;
        clearInterval(timer);
        for (const c of children) killTree(c);
        process.stdout.write(`\ntest-all: FAIL — lost the test-all mutex (${why}); stopped, released nothing\n`);
        process.exit(EXIT_LOST);
      };
      const handle = {
        beat: (step) => {
          if (released) return;
          const h = heartbeat({ lock: 'test-all', owner, step });
          if (h.exitCode === 0) return;
          lostRun(h.status || h.reason || `exit ${h.exitCode}`);
        },
        // The timer's check: read-only (lock.mjs status writes nothing), so it cannot overwrite the step or the beat.
        check: () => {
          if (released) return;
          const s = lockStatus({ lock: 'test-all' });
          if (s.status === 'fault') return;   // unreadable right now: not proof of loss
          if (s.holder !== owner) lostRun(s.holder ? 'the lock is held by someone else' : 'the lock is gone');
        },
        release: () => {
          if (released) return;
          released = true;
          clearInterval(timer);
          try { release({ lock: 'test-all', owner }); } catch { /* best effort */ }
        },
      };
      timer = setInterval(() => handle.check(), beatMs);
      timer.unref();
      return handle;
    }
    if (r.exitCode !== 10) {
      process.stderr.write(`test-all: mutex unusable (${r.reason || r.status}); running without it\n`);
      return { unusable: true };
    }
    if (announced === 0 || Date.now() - announced >= 60000) {
      announced = Date.now();
      process.stdout.write(`test-all: another run holds the test mutex (${r.holder || 'unknown'}); waiting…\n`);
    }
    await sleep(pollMs);
  }
}

function discoverSuites() {
  return readdirSync(HERE)
    .filter((f) => f.endsWith('.test.mjs'))
    .sort()
    .map((f) => ({ name: f, path: join(HERE, f) }));
}

// ── running one job, buffered ──────────────────────────────────────────────────────────────

// Children still running, so a lost mutex can stop them; and the run's private temp folder, given
// to every child as its TEMP (stage 0b).
const children = new Set();
let runTemp = null;
const tempEnv = () => (runTemp ? { TEMP: runTemp, TMP: runTemp, TMPDIR: runTemp } : {});

// Kill a child and everything it started. Only ever a child test-all itself spawned, and only while it
// is still running: a root that already exited may have had its PID reused, so it is never signalled.
function killTree(child) {
  if (!child || !child.pid) return;
  if (child.exitCode !== null || child.signalCode !== null) return;
  try { platformKillTree(child); } catch { /* gone */ }
  try { child.kill('SIGKILL'); } catch { /* already gone */ }
}

// Per-job time limit, read when a job starts so a test can set it.
const suiteTimeoutMs = () => Number.parseInt(process.env.NOVA_TEST_SUITE_TIMEOUT_MS ?? '', 10) || SUITE_TIMEOUT_MS;

const mutationTimeoutMs = () => Number.parseInt(process.env.NOVA_TEST_MUTATION_TIMEOUT_MS ?? '', 10) || MUTATION_TIMEOUT_MS;

function runJob({ label, argv, env, timeoutMs = suiteTimeoutMs(), graceMs = 10000 }) {
  return new Promise((resolve) => {
    const started = Date.now();
    let output = '';
    let timedOut = false;
    let done = false;
    const child = spawn(process.execPath, argv, { env: { ...process.env, ...tempEnv(), NOVA_TEST_ALL_HELD: '1', ...env }, stdio: ['ignore', 'pipe', 'pipe'], ...spawnOptionsForTree() });
    children.add(child);
    let grace = null;
    // The root has exited but `close` has not come: a grandchild holds the pipe. Wait a short grace, then stop
    // waiting. Nothing is killed: the root's PID is dead and may be reused, and no descendant was recorded.
    child.on('exit', (code, signal) => {
      children.delete(child);
      if (done || grace) return;
      grace = setTimeout(() => {
        output += `\ntest-all: FAIL — ${label} (pid ${child.pid}) exited (${signal || code}) but a pipe is held open by an orphan; stopped waiting, killed nothing\n`;
        timedOut = true;
        finish(false);
      }, graceMs);
    });
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(limit);
      clearTimeout(grace);
      children.delete(child);
      resolve({ label, ok: ok && !timedOut, output, seconds: (Date.now() - started) / 1000 });
    };
    const limit = setTimeout(() => {
      timedOut = true;
      const live = child.exitCode === null && child.signalCode === null;
      output += `\ntest-all: TIMEOUT — ${label} ran past ${Math.round(timeoutMs / 1000)}s; ${live ? 'its process tree was killed' : 'its root had already exited, nothing was killed'}\n`;
      killTree(child);
      // If a pipe is still held open after the kill, do not wait for it.
      clearTimeout(grace);
      grace = setTimeout(() => finish(false), graceMs);
    }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (d) => { output += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { output += d; });
    child.on('error', (e) => { output += `\ntest-all: could not start: ${e.message}\n`; });
    child.on('close', (status) => finish(status === 0));
  });
}

const testCount = (output) => {
  const m = output.match(/ℹ tests (\d+)/);
  return m ? Number(m[1]) : null;
};

function report(r, verbose) {
  const n = testCount(r.output);
  const tail = `${r.seconds.toFixed(1)}s${n === null ? '' : `, ${n} tests`}`;
  if (r.ok) {
    process.stdout.write(`  PASS  ${r.label}  (${tail})\n`);
    if (verbose) process.stdout.write(`${r.output.trimEnd()}\n\n`);
  } else {
    process.stdout.write(`\n── ${r.label} ${'─'.repeat(Math.max(0, 60 - r.label.length))}\n`);
    process.stdout.write(`${r.output.trimEnd()}\n  FAIL  ${r.label}  (${tail})\n\n`);
  }
}

// ── which files differ from main ───────────────────────────────────────────────────────────

function git(top, args) {
  const r = spawnSync('git', ['-C', top, '-c', 'core.quotepath=off', ...args], { encoding: 'utf8' });
  return r.error || r.status !== 0 ? null : r.stdout;
}

// { changed: Set of repo-relative paths | null, base: short sha | null, against: what base is }.
// null = git could not say, and the caller runs everything. With since, changes are measured from
// that commit, not the merge-base with main; a since that does not resolve is a null too, so a
// typo runs every check rather than none.
function changedFiles(since = null, dir = HERE) {
  const probe = spawnSync('git', ['-C', dir, 'rev-parse', '--show-toplevel'], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) return { changed: null, base: null };
  const top = probe.stdout.trim();

  let base = null;
  if (since !== null) {
    const out = git(top, ['rev-parse', '--verify', '--quiet', `${since}^{commit}`]);
    if (!out || !out.trim()) return { changed: null, base: null, unresolved: since };
    base = out.trim();
  } else {
    for (const ref of ['main', 'origin/main']) {
      const out = git(top, ['merge-base', 'HEAD', ref]);
      if (out && out.trim()) { base = out.trim(); break; }
    }
  }
  if (!base) return { changed: null, base: null };

  const tracked = git(top, ['diff', '--name-only', '--no-renames', '-z', base]);
  const untracked = git(top, ['ls-files', '--others', '--exclude-standard', '-z']);
  if (tracked === null || untracked === null) return { changed: null, base: null };
  const paths = `${tracked}\0${untracked}`.split('\0').filter(Boolean);
  return {
    changed: new Set(paths.map((p) => p.replace(/\\/g, '/'))), base: base.slice(0, 9),
    against: since !== null ? `${since}` : 'the merge-base with main',
  };
}

// Mutant slots for a check about to start: half the jobs while another check may run beside it,
// and every slot the running checks leave free when none is queued behind it.
function mutantSlotsFor({ jobs, inUse, queuedAfter }) {
  const half = Math.max(2, Math.floor(jobs / 2));
  return queuedAfter > 0 ? half : Math.max(2, jobs - inUse);
}

// What a run left in its private temp folder: { count, byPrefix: [[prefix, n], …] }, most first.
function leftovers(dir) {
  let names;
  try { names = readdirSync(dir); } catch { return { count: 0, byPrefix: [] }; }
  const tally = new Map();
  for (const n of names) {
    const p = n.replace(/[-_.]?[A-Za-z0-9]{6}$/, '') || n;
    tally.set(p, (tally.get(p) || 0) + 1);
  }
  return { count: names.length, byPrefix: [...tally].sort((a, b) => b[1] - a[1]) };
}

// ── args ───────────────────────────────────────────────────────────────────────────────────

function parseArgs(argv) {
  const opts = { full: false, verbose: false, jobs: null, since: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--full') opts.full = true;
    else if (a === '--verbose') opts.verbose = true;
    else if (/^--jobs=\d+$/.test(a) && Number(a.slice(7)) >= 1) opts.jobs = Number(a.slice(7));
    else if (/^--since=\S+$/.test(a)) opts.since = a.slice(8);
    else if (a === '--since' && argv[i + 1] && !argv[i + 1].startsWith('--')) opts.since = argv[++i];
    else return { error: `unknown argument "${a}" (use --full, --since=<ref>, --verbose, --jobs=N)` };
  }
  if (opts.jobs === null) {
    const env = Number.parseInt(process.env.NOVA_TEST_JOBS ?? '', 10);
    opts.jobs = env >= 1 ? env : defaultJobs();
  }
  return opts;
}

// ── main ───────────────────────────────────────────────────────────────────────────────────

async function main(argv = process.argv.slice(2)) {
  const opts = parseArgs(argv);
  if (opts.error) {
    console.error(`test-all: ${opts.error}`);
    return 2;
  }
  const mutex = await takeMutex();
  const held = mutex && mutex.release ? mutex : null;
  if (held) {
    const onSignal = (code) => { held.release(); process.exit(code); };
    process.once('SIGINT', () => onSignal(130));
    process.once('SIGTERM', () => onSignal(143));
    process.once('exit', () => held.release());
  }
  // A nested run (NOVA_TEST_ALL_HELD) uses the outer run's folder: its leftovers are the outer run's.
  if (!process.env.NOVA_TEST_ALL_HELD) {
    runTemp = mkdtempSync(join(tmpdir(), 'nova-test-all-'));
    process.once('exit', () => removeRunTemp());
  }
  try {
    return await runAll(opts, held);
  } finally {
    held?.release();
    removeRunTemp();
  }
}

// The run's verdict, always the last line printed.
const finalLine = ({ suites, checks, ok }) => `test-all: ${suites} suites, ${checks} mutation checks: ${ok ? 'PASS' : 'FAIL'}`;

function removeRunTemp() {
  if (!runTemp) return;
  try { rmSync(runTemp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch { /* a held file; the OS clears it later */ }
  runTemp = null;
}

async function runAll(opts, held) {
  const suites = discoverSuites();
  if (suites.length === 0) {
    console.error('test-all: FAIL — no *.test.mjs suites discovered; the glob found nothing.');
    return 1;
  }
  const started = Date.now();
  const results = [];
  // A nested run's writes are the outer run's to judge.
  const guardState = !process.env.NOVA_TEST_ALL_HELD;
  const stateFolders = guardState ? stateDirs() : [];
  const stateBefore = stateSnapshot(stateFolders);
  const eventsBefore = eventsSize(stateFolders);

  // The suites.
  const toJobs = (list) => list.flatMap((s) => {
    const n = SHARDS[s.name] ?? 1;
    return Array.from({ length: n }, (_, i) => ({
      suite: s.name,
      label: n === 1 ? s.name : `${s.name} [shard ${i + 1}/${n}]`,
      argv: ['--test', '--test-reporter=spec', s.path],
      env: n === 1 ? {} : { NOVA_TEST_SHARD: `${i}/${n}` },
    }));
  });
  const tail = new Set([...TIMING, ...SERIAL]);
  const jobs = orderLongestFirst(toJobs(suites.filter((s) => !tail.has(s.name))), readTimings());
  const timingJobs = toJobs(suites.filter((s) => TIMING.includes(s.name) && !SERIAL.includes(s.name)));
  const serialJobs = toJobs(suites.filter((s) => SERIAL.includes(s.name)));
  const total = jobs.length + timingJobs.length + serialJobs.length;
  process.stdout.write(`\ntest-all: ${suites.length} suite(s) as ${total} job(s), ${opts.jobs} at a time`
    + ` (then ${timingJobs.length} timing job(s) ${TIMING_JOBS} at a time, ${serialJobs.length} serial)\n`);
  const one = async (job) => {
    const r = await runJob(job);
    report(r, opts.verbose);
    results.push(r);
    held?.beat(job.label);
  };
  await pool(jobs, opts.jobs, one);
  await pool(timingJobs, TIMING_JOBS, one);
  await pool(serialJobs, 1, one);
  process.stdout.write(`
test-all: suites done in ${((Date.now() - started) / 1000).toFixed(1)}s
`);

  // Mutation checks, only the affected ones unless --full.
  const diff = opts.full ? { changed: new Set(), base: null } : changedFiles(opts.since);
  const { changed, base } = diff;
  if (diff.unresolved) process.stdout.write(`\ntest-all: --since ${diff.unresolved} does not resolve to a commit; running every mutation check\n`);
  const plan = selectChecks({ checks: MUTATION_CHECKS, changed, full: opts.full, against: diff.against });
  const toRun = plan.filter((c) => c.run);
  const skipped = plan.filter((c) => !c.run);
  process.stdout.write(`\ntest-all: mutation checks — ${toRun.length} to run, ${skipped.length} skipped`
    + `${base ? ` (changes measured against ${diff.against}, ${base})` : ''}\n`);
  for (const c of toRun) process.stdout.write(`  RUN   ${c.script} — ${c.why}\n`);
  for (const c of skipped) process.stdout.write(`  SKIP  ${c.script} — ${c.why}\n`);
  if (skipped.length) process.stdout.write('  (run with --full to run every mutation check)\n');

  // Two checks at a time. Each takes half the mutant slots while another may run beside it; the
  // last to start takes whatever the running one leaves free, so a lone check never idles half the box.
  let begun = 0;
  let inUse = 0;
  await pool(toRun, 2, async (c) => {
    begun += 1;
    const slots = mutantSlotsFor({ jobs: opts.jobs, inUse, queuedAfter: toRun.length - begun });
    inUse += slots;
    try {
      const r = await runJob({
        label: c.script,
        argv: [join(HERE, c.script)],
        timeoutMs: mutationTimeoutMs(),
        env: { NOVA_MUTANT_CONCURRENCY: String(slots) },
      });
      report(r, opts.verbose);
      results.push(r);
    } finally { inUse -= slots; }
    held?.beat(c.script);
  });
  writeTimings(results);

  // The state guard: nothing the run started may have written the repo's real state/.
  if (guardState) {
    const gained = [...stateGained(stateBefore, stateSnapshot(stateFolders)),
      ...eventsGrew(eventsBefore, eventsSize(stateFolders), process.env, stateFolders).map((p) => `${p} (grew, outside a live session)`)];
    if (gained.length) {
      results.push({ label: 'state guard', ok: false, seconds: 0,
        output: `test-all: the run wrote the real state/: ${gained.join(', ')}` });
      process.stdout.write(`
  FAIL  state guard — the run wrote the real state/: ${gained.join(', ')}
`);
    }
  }

  // The temp count: what the run left in its private temp folder.
  if (runTemp) {
    const left = leftovers(runTemp);
    const detail = left.byPrefix.slice(0, 8).map(([p, n]) => `${p}* ${n}`).join(', ');
    if (left.count > LEAK_MAX) {
      results.push({ label: 'temp leak', ok: false, seconds: 0,
        output: `test-all: the run left ${left.count} entries in its temp folder (more than ${LEAK_MAX}): ${detail}` });
      process.stdout.write(`\n  FAIL  temp leak — ${left.count} entries left (${detail})\n`);
    } else if (left.count > 0) {
      process.stdout.write(`\ntest-all: temp — ${left.count} entr${left.count === 1 ? 'y' : 'ies'} left, within ${LEAK_MAX} (${detail})\n`);
    }
  }

  const failed = results.filter((r) => !r.ok);
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  process.stdout.write(`\n${'═'.repeat(64)}\n`);
  if (failed.length) {
    process.stdout.write(`test-all: ${failed.length} of ${results.length} job(s) failed: ${failed.map((f) => f.label).join(', ')}\n`);
  }
  process.stdout.write(`test-all: ${skipped.length} mutation check(s) skipped; ${seconds}s\n`);
  process.stdout.write(`${finalLine({ suites: suites.length, checks: toRun.length, ok: failed.length === 0 })}\n`);
  return failed.length === 0 ? 0 : 1;
}

if (IS_ENTRYPOINT) {
  main().then(
    (code) => process.exit(code),
    (err) => { console.error(`test-all: FAIL — ${(err && err.stack) || err}`); process.exit(1); },
  );
}

export {
  main, discoverSuites, changedFiles, parseArgs, SHARDS, SERIAL, TIMING, defaultJobs, orderLongestFirst, takeMutex,
  mutantSlotsFor, leftovers, LEAK_MAX, finalLine, stateSnapshot, stateGained, eventsSize, eventsGrew, liveSessionIn, STATE_OWN, STATE_LIVE, runJob, killTree, SUITE_TIMEOUT_MS, MUTATION_TIMEOUT_MS, mutationTimeoutMs,
};
