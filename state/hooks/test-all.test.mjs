// test-all.test.mjs: the runner's own scheduling rules (state/hooks/test-all.mjs).
// Run: node --test state/hooks/test-all.test.mjs   (or: node state/hooks/test-all.mjs)
// Offline and light. It never takes the real test mutex: a run of test-all already holds it, and
// its children carry NOVA_TEST_ALL_HELD, which is exactly the case asserted below.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdirSync, existsSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { SHARDS, SERIAL, TIMING, defaultJobs, orderLongestFirst, takeMutex, discoverSuites, parseArgs,
  changedFiles, mutantSlotsFor, leftovers, LEAK_MAX, runJob, SUITE_TIMEOUT_MS, MUTATION_TIMEOUT_MS, mutationTimeoutMs, killTree, finalLine,
  stateSnapshot, stateGained, eventsSize, eventsGrew, liveSessionIn } from './test-all.mjs';
import { selectChecks } from './mutation-checks.mjs';
import { testTemp } from './test-temp.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));

test('default jobs are half the logical CPUs, never fewer than 2', () => {
  assert.equal(defaultJobs(16), 8);
  assert.equal(defaultJobs(15), 7);
  assert.equal(defaultJobs(4), 2);
  assert.equal(defaultJobs(2), 2);
  assert.equal(defaultJobs(1), 2);
});

test('--jobs and NOVA_TEST_JOBS still override the default', () => {
  assert.equal(parseArgs(['--jobs=5']).jobs, 5);
  const prev = process.env.NOVA_TEST_JOBS;
  process.env.NOVA_TEST_JOBS = '3';
  try { assert.equal(parseArgs([]).jobs, 3); } finally {
    if (prev === undefined) delete process.env.NOVA_TEST_JOBS; else process.env.NOVA_TEST_JOBS = prev;
  }
});

test('the pool starts the longest job first: measured time, else the static share, else last', () => {
  const jobs = [
    { label: 'a.test.mjs', suite: 'a.test.mjs' },
    { label: 'b.test.mjs', suite: 'b.test.mjs' },
    { label: 'detect.test.mjs', suite: 'detect.test.mjs' },
    { label: 'memory-anchor.test.mjs', suite: 'memory-anchor.test.mjs' },
  ];
  assert.deepEqual(orderLongestFirst(jobs, {}).map((j) => j.suite),
    ['memory-anchor.test.mjs', 'detect.test.mjs', 'a.test.mjs', 'b.test.mjs']);
  assert.equal(orderLongestFirst(jobs, { 'b.test.mjs': 500 })[0].suite, 'b.test.mjs');
});

test('timing, serial and sharded suites exist and do not overlap', () => {
  const names = discoverSuites().map((s) => s.name);
  for (const n of [...TIMING, ...SERIAL, ...Object.keys(SHARDS)]) assert.ok(names.includes(n), `${n} is not a suite`);
  for (const n of SERIAL) {
    assert.ok(!TIMING.includes(n), `${n} is both serial and timing`);
    assert.ok(!(n in SHARDS), `${n} is both serial and sharded`);
  }
  for (const n of TIMING) assert.ok(!(n in SHARDS), `${n} is both timing and sharded`);
});

test('every sharded suite honours NOVA_TEST_SHARD', () => {
  for (const n of Object.keys(SHARDS)) {
    assert.match(readFileSync(join(HERE, n), 'utf8'), /NOVA_TEST_SHARD/, `${n} ignores NOVA_TEST_SHARD`);
  }
});

test('the mutex is skipped by NOVA_TEST_NO_LOCK=1 and inside a held run', async () => {
  const keep = { n: process.env.NOVA_TEST_NO_LOCK, h: process.env.NOVA_TEST_ALL_HELD };
  try {
    process.env.NOVA_TEST_NO_LOCK = '1';
    delete process.env.NOVA_TEST_ALL_HELD;
    assert.equal(await takeMutex(), null);
    delete process.env.NOVA_TEST_NO_LOCK;
    process.env.NOVA_TEST_ALL_HELD = '1';
    assert.equal(await takeMutex(), null);
  } finally {
    if (keep.n === undefined) delete process.env.NOVA_TEST_NO_LOCK; else process.env.NOVA_TEST_NO_LOCK = keep.n;
    if (keep.h === undefined) delete process.env.NOVA_TEST_ALL_HELD; else process.env.NOVA_TEST_ALL_HELD = keep.h;
  }
});

// ── --since ─────────────────────────────────────────────────────────────────────

test('--since takes a ref in either spelling; a bare --since is an error', () => {
  assert.equal(parseArgs(['--since=HEAD~1']).since, 'HEAD~1');
  assert.equal(parseArgs(['--since', 'abc123']).since, 'abc123');
  assert.equal(parseArgs([]).since, null);
  assert.match(parseArgs(['--since']).error, /unknown argument/);
});

test('--since measures from its commit; one that does not resolve runs every check', () => {
  const head = changedFiles('HEAD');
  assert.ok(head.changed instanceof Set, 'HEAD resolves');
  assert.equal(head.against, 'HEAD');
  const bad = changedFiles('no-such-ref-nova');
  assert.equal(bad.changed, null);
  assert.equal(bad.unresolved, 'no-such-ref-nova');
  assert.ok(selectChecks({ changed: bad.changed }).every((c) => c.run), 'fail safe: everything runs');
  const skip = selectChecks({ checks: [{ script: 'x.mutation-check.mjs', guards: ['state/hooks/x.mjs'] }], changed: new Set(), always: [], against: 'abc' });
  assert.match(skip[0].why, /differs from abc/);
});

// ── mutant slots ───────────────────────────────────────────────────────────────────────────

test('a check with another queued behind it takes half the slots; the last takes what is free', () => {
  assert.equal(mutantSlotsFor({ jobs: 8, inUse: 0, queuedAfter: 3 }), 4);
  assert.equal(mutantSlotsFor({ jobs: 8, inUse: 4, queuedAfter: 0 }), 4, 'beside a running check');
  assert.equal(mutantSlotsFor({ jobs: 8, inUse: 0, queuedAfter: 0 }), 8, 'a lone check gets the box');
  assert.equal(mutantSlotsFor({ jobs: 3, inUse: 3, queuedAfter: 0 }), 2, 'never below 2');
});

// ── the run's temp folder ───────────────────────────────────────────────────────

test('leftovers counts what a run left, grouped by prefix', () => {
  const d = testTemp('nova-left-');
  for (const n of ['nova-mv-aB3dE9', 'nova-mv-Zz9yX8', 'other-test-123456', 'loose.log']) mkdirSync(join(d, n));
  const l = leftovers(d);
  assert.equal(l.count, 4);
  assert.deepEqual(l.byPrefix[0], ['nova-mv', 2]);
  assert.deepEqual(leftovers(join(d, 'missing')), { count: 0, byPrefix: [] });
  assert.ok(LEAK_MAX >= 1 && LEAK_MAX <= 10, 'a handful');
});

// ── a lost mutex stops the run (procedures/lock.md) ───────────────────────────

test('a heartbeat that finds the mutex lost stops at once with exit 20 and releases nothing', () => {
  const state = testTemp('nova-mutex-');
  const env = { ...process.env, NOVA_STATE_DIR: state, NOVA_LOCKS_LOG: join(state, 'locks.log') };
  delete env.NOVA_TEST_ALL_HELD;
  delete env.NOVA_TEST_NO_LOCK;
  const mod = pathToFileURL(join(HERE, 'test-all.mjs')).href;
  const code = `const { takeMutex } = await import(${JSON.stringify(mod)});
    const { rmSync } = await import('node:fs');
    const m = await takeMutex();
    rmSync(${JSON.stringify(join(state, '.test-all.lock'))}, { force: true });
    m.beat('after the lock was taken away');
    console.log('carried on');`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env, encoding: 'utf8', timeout: 30000 });
  assert.equal(r.status, 20, r.stdout + r.stderr);
  assert.match(r.stdout, /lost the test-all mutex/);
  assert.doesNotMatch(r.stdout, /carried on/);
  assert.equal(existsSync(join(state, '.test-all.lock')), false, 'nothing re-created or released over it');
});

// ── a hung suite is killed, tree and all ───────────────

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

test('a suite that sleeps forever is killed with its whole tree at the time limit and reported FAIL', async () => {
  const dir = testTemp('nova-hang-');
  const pidFile = join(dir, 'grandchild.pid');
  const fake = join(dir, 'hang.test.mjs');
  // The fake suite starts a grandchild that also sleeps forever (as a launcher wrapper would), then sleeps itself.
  writeFileSync(fake, `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));
setInterval(() => {}, 1000);
`);
  let gpid = null;
  try {
    const r = await runJob({ label: 'hang.test.mjs', argv: [fake], timeoutMs: 3000 });
    assert.equal(r.ok, false, 'a timed-out suite is a FAIL');
    assert.equal(r.label, 'hang.test.mjs');
    assert.match(r.output, /TIMEOUT — hang\.test\.mjs ran past 3s/);
    assert.ok(r.seconds < 20, `ended promptly (${r.seconds}s)`);
    gpid = Number(readFileSync(pidFile, 'utf8'));
    assert.ok(Number.isInteger(gpid) && gpid > 0);
    for (let i = 0; i < 50 && alive(gpid); i++) await new Promise((res) => setTimeout(res, 100));
    assert.equal(alive(gpid), false, 'the grandchild died with the tree');
  } finally {
    if (gpid && alive(gpid)) { try { process.kill(gpid, 'SIGKILL'); } catch { /* gone */ } }
  }
});

test('a suite that finishes inside the limit still passes, and the limit has a 10-minute default', async () => {
  const dir = testTemp('nova-fast-');
  const fake = join(dir, 'ok.test.mjs');
  writeFileSync(fake, 'console.log("fine");\n');
  const r = await runJob({ label: 'ok.test.mjs', argv: [fake], timeoutMs: 30000 });
  assert.equal(r.ok, true);
  assert.match(r.output, /fine/);
  assert.equal(SUITE_TIMEOUT_MS, 600000);
});

test('the mutex is beaten on a timer: a lost mutex stops the run even with no job step', () => {
  const state = testTemp('nova-mutex-timer-');
  const env = { ...process.env, NOVA_STATE_DIR: state, NOVA_LOCKS_LOG: join(state, 'locks.log'), NOVA_TEST_MUTEX_BEAT_MS: '200' };
  delete env.NOVA_TEST_ALL_HELD;
  delete env.NOVA_TEST_NO_LOCK;
  const mod = pathToFileURL(join(HERE, 'test-all.mjs')).href;
  const code = `const { takeMutex } = await import(${JSON.stringify(mod)});
    const { rmSync } = await import('node:fs');
    await takeMutex();
    rmSync(${JSON.stringify(join(state, '.test-all.lock'))}, { force: true });
    setTimeout(() => console.log('carried on'), 5000);
    setInterval(() => {}, 1000);`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env, encoding: 'utf8', timeout: 30000 });
  assert.equal(r.status, 20, r.stdout + r.stderr);
  assert.match(r.stdout, /lost the test-all mutex/);
  assert.doesNotMatch(r.stdout, /carried on/);
});

// ── review fixes: no kill of a dead root, a read-only timer, the mutation timeout ───────────

test('killTree never touches a root that has already exited (its PID may be reused)', async () => {
  const dead = spawn(process.execPath, ['-e', '0']);
  await new Promise((r) => dead.on('close', r));
  let called = 0;
  const realKill = dead.kill;
  dead.kill = (...a) => { called++; return realKill.apply(dead, a); };
  killTree(dead);
  assert.equal(called, 0, 'child.kill not called for a dead child');
  // The guard is the exit code: a dead root is never signalled, whatever the platform.
  assert.notEqual(dead.exitCode, null);
});

test('a root that exits while a grandchild holds the pipe ends FAIL after the grace, killing nothing', async () => {
  const dir = testTemp('nova-orphan-');
  const pidFile = join(dir, 'orphan.pid');
  const fake = join(dir, 'orphan.test.mjs');
  // The grandchild inherits stdout (holds the pipe) and outlives the root.
  writeFileSync(fake, `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 1, 2], detached: true });
g.unref();
writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));
`);
  let gpid = null;
  try {
    const r = await runJob({ label: 'orphan.test.mjs', argv: [fake], timeoutMs: 60000, graceMs: 1500 });
    assert.equal(r.ok, false);
    assert.match(r.output, /pipe is held open by an orphan; stopped waiting, killed nothing/);
    gpid = Number(readFileSync(pidFile, 'utf8'));
    assert.equal(alive(gpid), true, 'nothing was killed: the orphan is still there (stopped below)');
  } finally {
    if (gpid && alive(gpid)) { try { process.kill(gpid, 'SIGKILL'); } catch { /* gone */ } }
  }
});

test('the timer check is read-only: step and beat unchanged across a tick; a foreign owner is detected', () => {
  const state = testTemp('nova-mutex-ro-');
  const lockFile = join(state, '.test-all.lock');
  const env = { ...process.env, NOVA_STATE_DIR: state, NOVA_LOCKS_LOG: join(state, 'locks.log'), NOVA_TEST_MUTEX_BEAT_MS: '300' };
  delete env.NOVA_TEST_ALL_HELD;
  delete env.NOVA_TEST_NO_LOCK;
  const mod = pathToFileURL(join(HERE, 'test-all.mjs')).href;
  const snap = join(state, 'snap.json');
  const code = `const { takeMutex } = await import(${JSON.stringify(mod)});
    const fs = await import('node:fs');
    const m = await takeMutex();
    m.beat('job one');
    const before = fs.readFileSync(${JSON.stringify(lockFile)}, 'utf8');
    await new Promise((r) => setTimeout(r, 1200));   // several timer ticks
    const after = fs.readFileSync(${JSON.stringify(lockFile)}, 'utf8');
    fs.writeFileSync(${JSON.stringify(snap)}, JSON.stringify({ before, after }));
    const j = JSON.parse(after);
    j.owner = 'someone-else:2026-01-01T00:00:00Z';
    fs.writeFileSync(${JSON.stringify(lockFile)}, JSON.stringify(j));
    setTimeout(() => console.log('carried on'), 5000);
    setInterval(() => {}, 1000);`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env, encoding: 'utf8', timeout: 30000 });
  const { before, after } = JSON.parse(readFileSync(snap, 'utf8'));
  assert.equal(after, before, 'the lock file (step, beat) is byte-identical across the ticks');
  assert.equal(JSON.parse(before).step, 'job one', 'the step name is never overwritten');
  assert.equal(r.status, 20, r.stdout + r.stderr);
  assert.match(r.stdout, /lost the test-all mutex \(the lock is held by someone else\)/);
  assert.doesNotMatch(r.stdout, /carried on/);
});

test('timeouts: suites 10 min, mutation checks 30 min, each overridable', () => {
  assert.equal(SUITE_TIMEOUT_MS, 10 * 60 * 1000);
  assert.equal(MUTATION_TIMEOUT_MS, 30 * 60 * 1000);
  const keep = process.env.NOVA_TEST_MUTATION_TIMEOUT_MS;
  try {
    delete process.env.NOVA_TEST_MUTATION_TIMEOUT_MS;
    assert.equal(mutationTimeoutMs(), 1800000);
    process.env.NOVA_TEST_MUTATION_TIMEOUT_MS = '12345';
    assert.equal(mutationTimeoutMs(), 12345);
  } finally {
    if (keep === undefined) delete process.env.NOVA_TEST_MUTATION_TIMEOUT_MS; else process.env.NOVA_TEST_MUTATION_TIMEOUT_MS = keep;
  }
  assert.match(readFileSync(join(HERE, 'test-all.mjs'), 'utf8'), /timeoutMs: mutationTimeoutMs\(\)/, 'mutation checks use their own limit');
});

test('the final line names the suites, the mutation checks and the verdict', () => {
  assert.equal(finalLine({ suites: 12, checks: 3, ok: true }), 'test-all: 12 suites, 3 mutation checks: PASS');
  assert.equal(finalLine({ suites: 1, checks: 0, ok: false }), 'test-all: 1 suites, 0 mutation checks: FAIL');
});

test("the state guard names a new path under state/, but not test-all's own files or the live folders", () => {
  const state = join(testTemp('nova-state-guard-'), 'state');
  for (const d of ['hooks', 'host', 'session', 'ledger']) mkdirSync(join(state, d), { recursive: true });
  writeFileSync(join(state, 'pending-digest.md'), 'old\n');
  const before = stateSnapshot([state]);
  for (const f of ['.test-all.lock', '.test-all-timings.json', 'locks.log', 'hooks/x.mjs', 'host/beat.json', 'session/s.json']) writeFileSync(join(state, f), '');
  writeFileSync(join(state, 'pending-digest.md'), 'old\nmore\n');
  assert.deepEqual(stateGained(before, stateSnapshot([state])), []);
  writeFileSync(join(state, 'stray.json'), '{}\n');
  mkdirSync(join(state, 'scratch'));
  writeFileSync(join(state, 'scratch', 'x.md'), '');
  assert.deepEqual(stateGained(before, stateSnapshot([state])), [`${state}/scratch`, `${state}/scratch/x.md`, `${state}/stray.json`]);
});

test('the state guard lets the live session, its host and its cron jobs write while a run goes', () => {
  const state = join(testTemp('nova-state-live-'), 'state');
  mkdirSync(state, { recursive: true });
  const before = stateSnapshot([state]);
  const live = [
    'telegram/inbox/photo.jpg', 'telegram/bot.pid', 'secrets/telegram-token.txt', 'morning-brief/2026-11-26.sent',
    'ledger/ledger.json', '.ledger.lock', '.consolidate.lock', '.self-improve.lock', 'watches/rhythm.json',
    'pending-digest.md', 'telegram-reply-guard.log', 'memory-health.log', 'memory-events.jsonl',
    'memory-missed.md', 'memory-garden.md', 'memory-review.md', 'memory-review.archive.md', 'memory-verdicts.jsonl',
    'memory-retire-queue.jsonl', '.memory-retire-queue.2026-11-26.taken.jsonl', 'memory-status.jsonl',
    'memory-capture-runs.jsonl', '.memory-detect.2026-11-26.json', '.memory-detect.2026-11-26.part-1.json',
    '.memory-garden.2026-11-26.json', '.consolidate-deltas.2026-11-26.json', '.memory-turn-stamp.json',
    '.memory-inject-recent.json', '.memory-nightly-watch.json', 'self-improve-requests.jsonl', 'self-improve-metrics.jsonl',
    'self-improve-lessons.jsonl', 'self-improve-carryover.jsonl', '.self-improve-scan.2026-11-26.json',
    '.night-loop-deferred-2026-11-26',
  ];
  for (const f of live) {
    mkdirSync(dirname(join(state, f)), { recursive: true });
    writeFileSync(join(state, f), '');
  }
  assert.deepEqual(stateGained(before, stateSnapshot([state])), []);
});

test('outside a live session, memory-events.jsonl growing during the run fails the state guard', () => {
  const state = join(testTemp('nova-state-events-'), 'state');
  mkdirSync(state, { recursive: true });
  const none = eventsSize([state]);
  writeFileSync(join(state, 'memory-events.jsonl'), '{"a":1}\n');
  assert.deepEqual(eventsGrew(none, eventsSize([state]), {}), [`${state}/memory-events.jsonl`], 'created during the run');
  const before = eventsSize([state]);
  assert.deepEqual(eventsGrew(before, eventsSize([state]), {}), [], 'unchanged');
  writeFileSync(join(state, 'memory-events.jsonl'), '{"a":1}\n{"b":2}\n');
  const after = eventsSize([state]);
  assert.deepEqual(eventsGrew(before, after, {}), [`${state}/memory-events.jsonl`], 'grown');
  assert.deepEqual(eventsGrew(before, after, { NOVA_LIVE: '1' }), [], 'inside a live session her own capture writes it');
  assert.deepEqual(eventsGrew(before, after, { NOVA_LIVE: '' }), [`${state}/memory-events.jsonl`], 'an empty NOVA_LIVE is unset');
});

test('memory-events.jsonl growing is no failure while her live session runs: a live stamp in state/session counts, as NOVA_LIVE does', () => {
  const state = join(testTemp('nova-state-live-'), 'state');
  const stamps = join(state, 'session', 'stamps');
  mkdirSync(stamps, { recursive: true });
  const now = Date.now();
  const stamp = (id, fields) => writeFileSync(join(stamps, `${id}.json`), JSON.stringify({ sessionId: id, state: 'idle', at: now - 60000, startedAt: now - 3600000, ...fields }));
  assert.equal(liveSessionIn([state], now), false, 'no stamps');
  stamp('other', { live: false });
  assert.equal(liveSessionIn([state], now), false, 'the installer or a look-around session is not her');
  stamp('gone', { live: true, state: 'ended' });
  assert.equal(liveSessionIn([state], now), false, 'an ended session');
  stamp('old', { live: true, at: now - 25 * 3600000 });
  assert.equal(liveSessionIn([state], now), false, 'a stamp a day old: a session that died hard');
  writeFileSync(join(stamps, 'torn.json'), '{ not json');
  assert.equal(liveSessionIn([state], now), false, 'a torn stamp');
  stamp('nova', { live: true, state: 'busy' });
  assert.equal(liveSessionIn([state], now), true);
  writeFileSync(join(state, 'memory-events.jsonl'), '{"a":1}\n');
  const before = eventsSize([state]);
  writeFileSync(join(state, 'memory-events.jsonl'), '{"a":1}\n{"b":2}\n');
  assert.deepEqual(eventsGrew(before, eventsSize([state]), {}, [state]), [], 'her own capture writes it');
  rmSync(join(stamps, 'nova.json'));
  assert.deepEqual(eventsGrew(before, eventsSize([state]), {}, [state]), [`${state}/memory-events.jsonl`]);
});
