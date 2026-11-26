// lock.quiet.test.mjs — the declared quiet window in lock.mjs (procedures/lock.md).
// Run: node --test state/hooks/lock.quiet.test.mjs  (or: node state/hooks/test-all.mjs)
//
// The nightly memory job holds the `consolidate` lock while a subagent it dispatched judges the
// day, and it cannot beat until the subagent returns. It declares that wait on the heartbeat
// before it (`--quiet-for <minutes>`), so the Night loop, which waits on the lock, starts late
// rather than early. A crashed holder stops blocking once its window ends, and no window outlasts
// QUIET_MAX_MS. Each case runs the CLI as a process against a throwaway state folder. Time passes
// by moving the holder's recorded beat into the past: those are values a holder writes, not
// filesystem effects (see lock.test.mjs on the real-mtime rule).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import { QUIET_MAX_MS, ABANDON_HEARTBEAT_MS } from './lock.mjs';
import { testTemp } from './test-temp.mjs';

const LOCK = join(dirname(fileURLToPath(import.meta.url)), 'lock.mjs');
const MIN = 60 * 1000;

function sandbox() {
  const dir = testTemp('nova-lock-quiet-');
  const env = { ...process.env, NOVA_STATE_DIR: dir, NOVA_LOCKS_LOG: join(dir, 'locks.log') };
  const cli = (...args) => {
    const r = spawnSync(process.execPath, [LOCK, ...args, '--lock', 'consolidate'], { encoding: 'utf8', env });
    return { code: r.status, out: r.stdout ? JSON.parse(r.stdout.trim().split('\n').pop()) : null, err: r.stderr };
  };
  const path = join(dir, '.consolidate.lock');
  return {
    cli,
    path,
    read: () => JSON.parse(readFileSync(path, 'utf8')),
    // Moves the holder's last beat, and any window it declared, `ms` into the past.
    age(ms) {
      const rec = JSON.parse(readFileSync(path, 'utf8'));
      const shift = (v) => (v ? new Date(Date.parse(v) - ms).toISOString() : v);
      rec.heartbeat_at = shift(rec.heartbeat_at);
      rec.acquired_at = shift(rec.acquired_at);
      rec.quiet_until = shift(rec.quiet_until);
      writeFileSync(path, JSON.stringify(rec, null, 2) + '\n');
    },
    edit(fn) { const rec = JSON.parse(readFileSync(path, 'utf8')); fn(rec); writeFileSync(path, JSON.stringify(rec, null, 2) + '\n'); },
  };
}

function holding() {
  const s = sandbox();
  const a = s.cli('acquire', '--owner', 'memory-consolidate', '--command', 'nightly consolidation 2026-10-07');
  assert.equal(a.code, 0, a.err);
  return { ...s, token: a.out.owner };
}

test('a holder silent inside its declared quiet window is live: the waiter stands off', () => {
  const s = holding();
  const b = s.cli('heartbeat', '--owner', s.token, '--step', 'judge 2026-10-07 part 1', '--quiet-for', '45');
  assert.equal(b.code, 0, b.err);
  s.age(40 * MIN);
  const st = s.cli('status');
  assert.equal(st.code, 10, 'live: the Night loop waits');
  assert.equal(st.out.rule, 'quiet');
  // /remember (or another consolidation) cannot reclaim it either.
  const other = s.cli('acquire', '--owner', 'remember');
  assert.equal(other.code, 10);
  assert.equal(s.read().owner, s.token, 'still the holder\'s lock');
  // The holder comes back and carries on with its token.
  assert.equal(s.cli('heartbeat', '--owner', s.token, '--step', 'record').code, 0);
});

test('the same silence without a declared window is abandonment, as before', () => {
  const s = holding();
  assert.equal(s.cli('heartbeat', '--owner', s.token, '--step', 'capture').code, 0);
  s.age(40 * MIN);
  const st = s.cli('status');
  assert.equal(st.code, 0, 'not live');
  assert.equal(st.out.rule, 'heartbeat');
});

test('a crashed holder stops blocking once its window ends', () => {
  const s = holding();
  assert.equal(s.cli('heartbeat', '--owner', s.token, '--step', 'judge', '--quiet-for', '45').code, 0);
  s.age(46 * MIN);
  const st = s.cli('status');
  assert.equal(st.code, 0, 'past the window: the Night loop may start');
  assert.equal(st.out.status, 'abandoned');
  const re = s.cli('acquire', '--owner', 'memory-consolidate');
  assert.equal(re.code, 0, 'a later run reclaims it');
  assert.equal(re.out.status, 'reclaimed');
});

test('no window outlasts the ceiling: a longer one is refused, and a forged one counts for nothing', () => {
  const s = holding();
  const max = QUIET_MAX_MS / MIN;
  for (const bad of [String(max + 1), '0', '-5', 'soon', '']) {
    const r = s.cli('heartbeat', '--owner', s.token, '--quiet-for', bad);
    assert.equal(r.code, 20, `--quiet-for ${JSON.stringify(bad)} is a fault`);
  }
  assert.equal(s.read().heartbeat_count, 0, 'a refused beat writes nothing');
  assert.equal(s.cli('heartbeat', '--owner', s.token, '--quiet-for', String(max)).code, 0, 'the ceiling itself is allowed');
  // A window written past the ceiling (by hand, or by a bug) is ignored.
  s.edit((rec) => { rec.quiet_until = new Date(Date.parse(rec.heartbeat_at) + QUIET_MAX_MS + 10 * MIN).toISOString(); });
  s.age(ABANDON_HEARTBEAT_MS + MIN);
  assert.equal(s.cli('status').code, 0, 'the forged window does not keep it live');
});

test('the next beat ends the window', () => {
  const s = holding();
  assert.equal(s.cli('heartbeat', '--owner', s.token, '--quiet-for', '45').code, 0);
  assert.ok(s.read().quiet_until);
  assert.equal(s.cli('heartbeat', '--owner', s.token, '--step', 'record').code, 0);
  assert.equal(s.read().quiet_until, null);
  s.age(20 * MIN);
  assert.equal(s.cli('status').code, 0, 'the 15-minute rule is back');
  assert.ok(existsSync(s.path));
});

// ---- quietBusy: the in-process option that mutes the `busy` audit line (no CLI flag) ----------
// A caller that queues on a busy lock (test-all) logs the first refusal and passes quietBusy on
// the polls after it. Only that one log line changes; the answer is the same.

import { acquire, release } from './lock.mjs';

function logLines(path) {
  return existsSync(path) ? readFileSync(path, 'utf8').split('\n').filter(Boolean) : [];
}

function busyFixture() {
  const dir = testTemp('nova-lock-qb-');
  const path = join(dir, '.qb.lock');
  const logPath = join(dir, 'locks.log');
  const first = acquire({ path, logPath, owner: 'holder', command: 'holds it' });
  assert.equal(first.exitCode, 0);
  return { path, logPath, token: first.owner };
}

test('quietBusy: a busy refusal is logged by default, and not when quietBusy is set', () => {
  const f = busyFixture();
  const before = logLines(f.logPath).length;
  const loud = acquire({ path: f.path, logPath: f.logPath, owner: 'waiter' });
  assert.equal(loud.exitCode, 10);
  assert.equal(loud.status, 'busy');
  const afterLoud = logLines(f.logPath);
  assert.equal(afterLoud.length, before + 1, 'default: one busy line');
  assert.match(afterLoud[afterLoud.length - 1], /busy/);

  const quiet = acquire({ path: f.path, logPath: f.logPath, owner: 'waiter', quietBusy: true });
  assert.equal(quiet.exitCode, 10, 'same answer');
  assert.equal(quiet.status, 'busy');
  assert.equal(quiet.holder, loud.holder);
  assert.equal(logLines(f.logPath).length, afterLoud.length, 'quietBusy: nothing appended');
  const rec = JSON.parse(readFileSync(f.path, 'utf8'));
  assert.equal(rec.owner, f.token, 'the holder\'s lock is untouched either way');
});

test('quietBusy: a free lock is still acquired and logged, so only the busy line is muted', () => {
  const dir = testTemp('nova-lock-qb-');
  const logPath = join(dir, 'locks.log');
  const path = join(dir, '.free.lock');
  const r = acquire({ path, logPath, owner: 'solo', quietBusy: true });
  assert.equal(r.exitCode, 0);
  assert.equal(r.status, 'acquired');
  assert.equal(logLines(logPath).length, 1, 'the acquire line is written');
  assert.equal(release({ path, logPath, owner: r.owner }).exitCode, 0);
});
