// lock.test.mjs — the test matrix for lock.mjs (convention: procedures/lock.md).
// Run: node --test state/hooks/lock.test.mjs   (or: node state/hooks/test-all.mjs)
//
// Five lock states × acquire / stand-off / reclaim, plus the two filesystem hazards
// (exclusivity, real mtime) and the safety properties the whole design rests on.
//
// DISCIPLINE, non-negotiable: every case is mkdtemp-scoped with NOVA_LOCKS_LOG
// redirected. This suite NEVER touches the real state/.
//
// The real-mtime rule, because it is the trap this suite exists to avoid: fixtures that
// FABRICATE the one filesystem effect a guard depends on let the suite pass while the
// guard is inert in production. The one filesystem effect THIS
// predicate depends on is mtime — so the mtime case below creates the file for real,
// sets a small real age threshold, and lets it genuinely age on the wall clock. There is
// a companion assertion that this file fabricates no mtimes at all.
// (Fabricating heartbeat_at / acquired_at CONTENT stays legitimate: those are values a
// holder writes into a file, not filesystem effects.)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  LOCKS, ABANDON_HEARTBEAT_MS, ABANDON_AGE_MS,
  readLockState, isAbandoned, acquire, heartbeat, release, status,
} from './lock.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const MIN = 60 * 1000;

// The one test name the mutation check greps for. Kept as a constant so a rename
// cannot silently decouple the two.
export const DEFECT_CASE = 'live heartbeat, long-held';

// ---------------------------------------------------------------------------
// Harness — every case gets its own throwaway directory and its own locks.log.
// ---------------------------------------------------------------------------

function withTmp(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'nova-lock-test-'));
  const prevLog = process.env.NOVA_LOCKS_LOG;
  const logPath = join(dir, 'locks.log');
  process.env.NOVA_LOCKS_LOG = logPath;
  try {
    return fn({ dir, lockPath: join(dir, '.test-lock'), logPath });
  } finally {
    if (prevLog === undefined) delete process.env.NOVA_LOCKS_LOG;
    else process.env.NOVA_LOCKS_LOG = prevLog;
    rmSync(dir, { recursive: true, force: true });
  }
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const iso = (ms) => new Date(ms).toISOString();

// Write a lock fixture. Timestamp CONTENT is fabricated on purpose — these are values a
// holder writes, not filesystem effects (see the real-mtime note at the top).
function writeLock(path, fields) {
  writeFileSync(path, JSON.stringify(fields, null, 2) + '\n');
}

function snapshot(path) {
  return { bytes: readFileSync(path, 'utf8'), mtimeMs: statSync(path).mtimeMs };
}
function assertUnchanged(path, before, what) {
  const after = snapshot(path);
  assert.equal(after.bytes, before.bytes, `${what}: lock BYTES must be unchanged (never touch a live lock)`);
  assert.equal(after.mtimeMs, before.mtimeMs, `${what}: lock MTIME must be unchanged (never touch a live lock)`);
}

function logRecords(logPath) {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

// ---------------------------------------------------------------------------
// THE MATRIX — five states × acquire / stand-off / reclaim.
// ---------------------------------------------------------------------------

test('absent lock — status is free, acquire succeeds and mints an owner token', () => {
  withTmp(({ lockPath, logPath }) => {
    const s = status({ path: lockPath });
    assert.equal(s.status, 'free');
    assert.equal(s.rule, 'absent');
    assert.equal(s.exitCode, 0);

    const a = acquire({ path: lockPath, owner: 'memory-consolidate.md', command: 'watch-consolidated' });
    assert.equal(a.status, 'acquired');
    assert.equal(a.exitCode, 0);
    assert.match(a.owner, /^memory-consolidate.md:\d{4}-\d{2}-\d{2}T/, 'owner token is "<procedure>:<UTC ISO>"');

    const rec = JSON.parse(readFileSync(lockPath, 'utf8'));
    for (const f of ['owner', 'host', 'command', 'acquired_at', 'heartbeat_at']) {
      assert.ok(f in rec, `the lock record names ${f} verbatim`);
    }
    assert.equal(rec.heartbeat_count, 0, 'a fresh acquire has proved no beat yet');
    assert.ok(!('pid' in rec), 'no pid field: a pid proves nothing across hosts and restarts');

    const events = logRecords(logPath).map((r) => r.event);
    assert.deepEqual(events, ['acquire']);
  });
});

test('live heartbeat, FRESH (beat 30s ago) — BUSY, and the lock is untouched', () => {
  withTmp(({ lockPath }) => {
    const now = Date.now();
    writeLock(lockPath, {
      owner: 'self-improve.md:x', host: 'h', command: 'self-improve',
      acquired_at: iso(now - 2 * MIN), heartbeat_at: iso(now - 30 * 1000),
      heartbeat_count: 3, max_gap_ms: 40000, step: 'page 2',
    });
    const before = snapshot(lockPath);
    const a = acquire({ path: lockPath, owner: 'memory-consolidate.md', now });
    assert.equal(a.status, 'busy');
    assert.equal(a.exitCode, 10);
    assert.equal(a.rule, 'heartbeat');
    assertUnchanged(lockPath, before, 'fresh-heartbeat stand-off');
  });
});

test(`${DEFECT_CASE} (acquired 3h ago, beat 1m ago) — BUSY: the age-only defect`, () => {
  withTmp(({ lockPath }) => {
    const now = Date.now();
    // A perfectly healthy, slow run: three hours old, beating a minute ago. Under the
    // OLD age-only rule this lock is reclaimed and two writers land on the same store.
    writeLock(lockPath, {
      owner: 'memory-consolidate.md:old', host: 'h', command: 'consolidate',
      acquired_at: iso(now - 180 * MIN), heartbeat_at: iso(now - 1 * MIN),
      heartbeat_count: 42, max_gap_ms: 90000, step: 'wiki page 7',
    });
    const before = snapshot(lockPath);
    const a = acquire({ path: lockPath, owner: 'self-improve.md', now });
    assert.equal(a.status, 'busy', 'liveness BEATS age — a heartbeating holder is never reclaimed');
    assert.equal(a.exitCode, 10);
    assert.equal(a.rule, 'heartbeat');
    assertUnchanged(lockPath, before, 'long-held stand-off');
  });
});

test('stopped heartbeat (silent 20m) — RECLAIM, and the record names the previous holder', () => {
  withTmp(({ lockPath, logPath }) => {
    const now = Date.now();
    const lastBeat = now - 20 * MIN;
    writeLock(lockPath, {
      owner: 'memory-consolidate.md:dead', host: 'h', command: 'consolidate',
      acquired_at: iso(now - 25 * MIN), heartbeat_at: iso(lastBeat),
      heartbeat_count: 7, max_gap_ms: 61000, step: 'cross-update wiki',
    });
    const a = acquire({ path: lockPath, owner: 'self-improve.md', now });
    assert.equal(a.status, 'reclaimed');
    assert.equal(a.exitCode, 0);
    assert.equal(a.rule, 'heartbeat');

    const rec = logRecords(logPath).find((r) => r.event === 'reclaim');
    assert.ok(rec, 'a reclaim is NEVER unrecorded');
    assert.equal(rec.previous_owner, 'memory-consolidate.md:dead');
    assert.equal(rec.previous_heartbeat_at, iso(lastBeat), 'the record names the previous holder AND its last heartbeat');
    assert.equal(rec.rule, 'heartbeat');
    assert.ok(rec.silence_ms >= 20 * MIN);
    assert.equal(rec.threshold_ms, ABANDON_HEARTBEAT_MS);
    assert.equal(rec.new_owner, a.owner);

    const held = JSON.parse(readFileSync(lockPath, 'utf8'));
    assert.equal(held.owner, a.owner, 'the reclaimer now holds the lock');
  });
});

test('no heartbeat field, YOUNG (acquired 10m ago) — busy on the age rule', () => {
  withTmp(({ lockPath }) => {
    const now = Date.now();
    writeLock(lockPath, { owner: 'old-tool', acquired_at: iso(now - 10 * MIN) });
    const before = snapshot(lockPath);
    const a = acquire({ path: lockPath, owner: 'memory-consolidate.md', now });
    assert.equal(a.status, 'busy');
    assert.equal(a.rule, 'age');
    assertUnchanged(lockPath, before, 'young no-heartbeat stand-off');
  });
});

test('no heartbeat field, OLD (acquired 45m ago) — reclaimed on the age rule', () => {
  withTmp(({ lockPath, logPath }) => {
    const now = Date.now();
    writeLock(lockPath, { owner: 'old-tool', acquired_at: iso(now - 45 * MIN) });
    const a = acquire({ path: lockPath, owner: 'memory-consolidate.md', now });
    assert.equal(a.status, 'reclaimed');
    assert.equal(a.rule, 'age');
    const rec = logRecords(logPath).find((r) => r.event === 'reclaim');
    assert.equal(rec.rule, 'age');
    assert.equal(rec.threshold_ms, ABANDON_AGE_MS);
  });
});

test('NON-JSON lock (scrapeable ISO) — a hand-written lock still ages out', () => {
  withTmp(({ lockPath }) => {
    const now = Date.now();
    // A hand-written lock carries free text, not JSON.
    writeFileSync(lockPath, `held by consolidate since ${iso(now - 45 * MIN)} (nightly)\n`);
    const a = acquire({ path: lockPath, owner: 'memory-consolidate.md', now });
    assert.equal(a.status, 'reclaimed');
    assert.equal(a.rule, 'age');

    const young = mkdtempSync(join(tmpdir(), 'nova-lock-prose-'));
    try {
      const p = join(young, '.test-lock');
      writeFileSync(p, `held by consolidate since ${iso(now - 5 * MIN)}\n`);
      const b = acquire({ path: p, owner: 'memory-consolidate.md', now });
      assert.equal(b.status, 'busy');
      assert.equal(b.rule, 'age');
    } finally { rmSync(young, { recursive: true, force: true }); }
  });
});

test('no timestamp at ALL — falls back to the file’s own mtime, not special-cased', () => {
  withTmp(({ lockPath }) => {
    writeFileSync(lockPath, 'locked\n');       // just created ⇒ mtime is now
    const a = acquire({ path: lockPath, owner: 'memory-consolidate.md' });
    assert.equal(a.status, 'busy');
    assert.equal(a.rule, 'mtime');
  });
});

// ---------------------------------------------------------------------------
// Real mtime — the mtime flip, produced FOR REAL on the wall clock.
// ---------------------------------------------------------------------------

test('Real mtime — the mtime rule flips for REAL as the file genuinely ages', () => {
  withTmp(({ lockPath }) => {
    const AGE_MS = 200;                       // a small REAL threshold
    writeFileSync(lockPath, 'locked\n');      // real file, real mtime, real clock

    const fresh = status({ path: lockPath, ageMs: AGE_MS });
    assert.equal(fresh.status, 'live', 'a just-created lock is within the age rule');
    assert.equal(fresh.rule, 'mtime');

    sleepSync(AGE_MS + 250);                  // let it age on the wall clock

    const aged = status({ path: lockPath, ageMs: AGE_MS });
    assert.equal(aged.status, 'abandoned', 'the SAME file, aged for real, flips to abandoned');
    assert.equal(aged.rule, 'mtime');
  });
});

test('Real-mtime companion — this suite fabricates no mtimes', () => {
  // Built by concatenation so the needle itself never appears as a literal here.
  const needle = 'utimes' + 'Sync';
  const src = readFileSync(join(HERE, 'lock.test.mjs'), 'utf8');
  assert.ok(!src.includes(needle), `the suite must not fabricate mtimes — found ${needle}`);
});

// ---------------------------------------------------------------------------
// Exclusivity — exclusivity comes from a primitive that genuinely throws.
// ---------------------------------------------------------------------------

test('Exclusivity — two acquires in one process: the second is busy because openSync("wx") really threw', () => {
  withTmp(({ lockPath }) => {
    const first = acquire({ path: lockPath, owner: 'a.md' });
    assert.equal(first.status, 'acquired');
    const second = acquire({ path: lockPath, owner: 'b.md' });
    assert.equal(second.status, 'busy', 'the create-exclusive open must have thrown EEXIST');
    assert.equal(second.exitCode, 10);
    const held = JSON.parse(readFileSync(lockPath, 'utf8'));
    assert.equal(held.owner, first.owner, 'the first holder still owns it');
  });
});

test('Exclusivity companion — lock.mjs contains no renameSync call and imports no rename', () => {
  const src = readFileSync(join(HERE, 'lock.mjs'), 'utf8');
  assert.ok(!/renameSync\s*\(/.test(src), 'no renameSync call: rename REPLACES silently');
  const importBlock = src.slice(0, src.indexOf("from 'node:os'"));
  assert.ok(!importBlock.includes('renameSync'), 'renameSync must not even be imported');
  assert.ok(!/\brename\b\s*\(/.test(src), 'no rename of any form — there is no move-aside protocol');
});

// ---------------------------------------------------------------------------
// The never-beat rule — the single most important safety property.
// ---------------------------------------------------------------------------

test('never-beat — a holder that has NOT proved a beat is judged at 30 minutes, not 15', () => {
  withTmp(({ lockPath }) => {
    const now = Date.now();
    // heartbeat_at IS present (every new acquire writes it) but heartbeat_count is 0.
    const fields = {
      owner: 'memory-consolidate.md:x', host: 'h', command: 'consolidate',
      acquired_at: iso(now - 20 * MIN), heartbeat_at: iso(now - 20 * MIN),
      heartbeat_count: 0, max_gap_ms: 0, step: 'acquired',
    };
    writeLock(lockPath, fields);
    const a = acquire({ path: lockPath, owner: 'self-improve.md', now });
    assert.equal(a.status, 'busy', '20 minutes without a proved beat is still LIVE — 30 min, not 15');
    assert.equal(a.rule, 'never-beat');

    // …and it does age out at the 30-minute rule.
    writeLock(lockPath, { ...fields, acquired_at: iso(now - 45 * MIN), heartbeat_at: iso(now - 45 * MIN) });
    const b = acquire({ path: lockPath, owner: 'self-improve.md', now });
    assert.equal(b.status, 'reclaimed');
    assert.equal(b.rule, 'never-beat');
  });
});

// ---------------------------------------------------------------------------
// Predicate edge cases.
// ---------------------------------------------------------------------------

test('a FUTURE-dated heartbeat counts as fresh — the safe direction', () => {
  const now = Date.now();
  const v = isAbandoned({
    present: true, mtimeMs: now,
    parsed: { owner: 'x', acquired_at: iso(now - 60 * MIN), heartbeat_at: iso(now + 40 * MIN), heartbeat_count: 5 },
  }, now);
  assert.equal(v.state, 'live');
  assert.equal(v.rule, 'heartbeat');
});

// The reclaim boundary is EXCLUSIVE: silence must EXCEED the threshold. A '>' -> '>='
// mutant is otherwise invisible, and it decides whether a lock at exactly 15 minutes
// of silence is reclaimed out from under a holder that is about to beat.
test('exactly at the threshold is still LIVE; one ms past it is abandoned', () => {
  const now = Date.now();
  const at = (silenceMs) => isAbandoned({
    present: true, mtimeMs: now,
    parsed: {
      owner: 'x',
      acquired_at: iso(now - 3 * 60 * MIN),
      heartbeat_at: iso(now - silenceMs),
      heartbeat_count: 7,
    },
  }, now);
  assert.equal(at(ABANDON_HEARTBEAT_MS).state, 'live', 'exactly at the threshold is NOT yet abandoned');
  assert.equal(at(ABANDON_HEARTBEAT_MS + 1).state, 'abandoned', 'one ms past it is');
});

// The same exclusive-boundary rule applies to the OTHER two age paths. Closing it for
// the heartbeat rule alone left '>' -> '>=' mutants alive on rules 4 and 5.
test('the AGE and MTIME rules use the same exclusive boundary', () => {
  const now = Date.now();

  // Rule 4 — no heartbeat field at all, judged on acquired_at at the 30-min age rule.
  const byAge = (ageMs) => isAbandoned({
    present: true, mtimeMs: now,
    parsed: { owner: 'x', acquired_at: iso(now - ageMs) },
  }, now);
  assert.equal(byAge(ABANDON_AGE_MS).state, 'live', 'exactly at the age threshold is NOT yet abandoned');
  assert.equal(byAge(ABANDON_AGE_MS + 1).state, 'abandoned', 'one ms past it is');

  // The NEVER-BEAT rule (heartbeat_at present, heartbeat_count 0) has its OWN age
  // comparison, distinct from rule 4's. It was the one boundary a '>=' mutant survived.
  const neverBeat = (ageMs) => isAbandoned({
    present: true, mtimeMs: now,
    parsed: { owner: 'x', acquired_at: iso(now - ageMs), heartbeat_at: iso(now - ageMs), heartbeat_count: 0 },
  }, now);
  assert.equal(neverBeat(ABANDON_AGE_MS).state, 'live', 'exactly at the never-beat threshold is NOT yet abandoned');
  assert.equal(neverBeat(ABANDON_AGE_MS).rule, 'never-beat');
  assert.equal(neverBeat(ABANDON_AGE_MS + 1).state, 'abandoned', 'one ms past it is');

  // Rule 5 — no parseable timestamp at all, falls back to the file's own mtime.
  const byMtime = (ageMs) => isAbandoned({
    present: true, raw: 'not json, no date', parsed: null, mtimeMs: now - ageMs,
  }, now);
  assert.equal(byMtime(ABANDON_AGE_MS).state, 'live', 'exactly at the mtime threshold is NOT yet abandoned');
  assert.equal(byMtime(ABANDON_AGE_MS + 1).state, 'abandoned', 'one ms past it is');
});

test('rule 6 — an unreadable mtime is FAULT ONLY: never reclaim, exit 20', () => {
  const now = Date.now();
  const v = isAbandoned({ present: true, raw: 'garbage', parsed: null, mtimeMs: null, mtimeError: 'EPERM' }, now);
  assert.equal(v.state, 'fault', 'reclaiming on zero evidence can clear a LIVE holder: forbidden');
  assert.equal(v.rule, 'mtime-unreadable');
  assert.notEqual(v.state, 'abandoned');
});

test('malformed inputs never throw — a bad lock is a classified state, not an exception', () => {
  withTmp(({ lockPath }) => {
    for (const body of ['', '{', 'null', '[]', '{"heartbeat_at":"not-a-date","heartbeat_count":"many"}', ' ']) {
      writeFileSync(lockPath, body);
      const d = readLockState(lockPath);
      const v = isAbandoned(d, Date.now());
      assert.ok(['free', 'live', 'abandoned', 'fault'].includes(v.state), `classified: ${body}`);
    }
    assert.doesNotThrow(() => readLockState(join(lockPath, 'nope', 'deeper')));
    assert.doesNotThrow(() => isAbandoned(undefined, Date.now()));
    assert.doesNotThrow(() => isAbandoned(null, Date.now()));
    assert.equal(isAbandoned(null, Date.now()).state, 'free');
  });
});

// ---------------------------------------------------------------------------
// heartbeat / release — owner-checked, and they refuse a foreign lock.
// ---------------------------------------------------------------------------

test('heartbeat advances the beat, the count and max_gap_ms', () => {
  withTmp(({ lockPath, logPath }) => {
    const t0 = Date.now();
    const a = acquire({ path: lockPath, owner: 'memory-consolidate.md', now: t0 });
    const h1 = heartbeat({ path: lockPath, owner: a.owner, step: 'staged', now: t0 + 5000 });
    assert.equal(h1.status, 'beat');
    assert.equal(h1.heartbeatCount, 1);
    const h2 = heartbeat({ path: lockPath, owner: a.owner, step: 'filed', now: t0 + 5000 + 90000 });
    assert.equal(h2.heartbeatCount, 2);
    assert.equal(h2.maxGapMs, 90000, 'max_gap_ms carries the gap evidence');
    const rec = JSON.parse(readFileSync(lockPath, 'utf8'));
    assert.equal(rec.step, 'filed');
    assert.equal(rec.max_gap_ms, 90000);
    // Heartbeats are NOT logged — one or two lines per lifecycle.
    assert.deepEqual(logRecords(logPath).map((r) => r.event), ['acquire']);
  });
});

test('a FOREIGN-owner heartbeat returns lost and modifies nothing', () => {
  withTmp(({ lockPath }) => {
    acquire({ path: lockPath, owner: 'a.md' });
    const before = snapshot(lockPath);
    const h = heartbeat({ path: lockPath, owner: 'someone-else:2020-01-01T00:00:00.000Z', step: 's' });
    assert.equal(h.status, 'lost');
    assert.equal(h.exitCode, 20);
    assertUnchanged(lockPath, before, 'foreign heartbeat');
  });
});

test('a FOREIGN-owner release refuses — it never unlinks someone else’s lock', () => {
  withTmp(({ lockPath }) => {
    acquire({ path: lockPath, owner: 'a.md' });
    const before = snapshot(lockPath);
    const r = release({ path: lockPath, owner: 'someone-else:2020-01-01T00:00:00.000Z' });
    assert.equal(r.status, 'lost');
    assert.equal(r.exitCode, 20);
    assert.equal(r.at, 'release', 'release-time lost is reported as its own case — the work itself is unaffected');
    assert.ok(existsSync(lockPath), 'the other holder’s lock must survive');
    assertUnchanged(lockPath, before, 'foreign release');
  });
});

test('heartbeat and release on a MISSING lock both return lost — loud over idempotent', () => {
  withTmp(({ lockPath }) => {
    const h = heartbeat({ path: lockPath, owner: 'a.md:z', step: 's' });
    assert.equal(h.status, 'lost');
    const r = release({ path: lockPath, owner: 'a.md:z' });
    assert.equal(r.status, 'lost');
    assert.equal(r.at, 'release');
  });
});

test('release by the owner unlinks the lock and records the gap evidence once', () => {
  withTmp(({ lockPath, logPath }) => {
    const t0 = Date.now();
    const a = acquire({ path: lockPath, owner: 'memory-consolidate.md', now: t0 });
    heartbeat({ path: lockPath, owner: a.owner, step: 's1', now: t0 + 30000 });
    const r = release({ path: lockPath, owner: a.owner, now: t0 + 60000 });
    assert.equal(r.status, 'released');
    assert.equal(r.exitCode, 0);
    assert.ok(!existsSync(lockPath));
    const rec = logRecords(logPath).find((x) => x.event === 'release');
    assert.equal(rec.heartbeat_count, 1);
    assert.equal(rec.max_gap_ms, 30000);
    assert.equal(rec.held_ms, 60000);
  });
});

// ---------------------------------------------------------------------------
// status is a pure read.
// ---------------------------------------------------------------------------

test('status writes NOTHING — no lock write, no log append', () => {
  withTmp(({ lockPath, logPath }) => {
    const now = Date.now();
    writeLock(lockPath, {
      owner: 'x', acquired_at: iso(now - 60 * MIN), heartbeat_at: iso(now - 10 * 1000), heartbeat_count: 4,
    });
    const before = snapshot(lockPath);
    const s = status({ path: lockPath, now });
    assert.equal(s.status, 'live');
    assert.equal(s.exitCode, 10, 'a live holder ⇒ 10 ⇒ the backup skips the push');
    assertUnchanged(lockPath, before, 'status read');
    assert.ok(!existsSync(logPath), 'status must not append to locks.log');

    // An abandoned lock is exit 0 — the backup pushes, because it pushes COMMITS.
    writeLock(lockPath, { owner: 'x', acquired_at: iso(now - 60 * MIN), heartbeat_at: iso(now - 40 * MIN), heartbeat_count: 4 });
    assert.equal(status({ path: lockPath, now }).exitCode, 0);
    assert.ok(!existsSync(logPath));
  });
});

// ---------------------------------------------------------------------------
// A reclaim that cannot be recorded is a REFUSED reclaim.
// ---------------------------------------------------------------------------

test('an unopenable log path makes the reclaim a FAULT, and the lock is untouched', () => {
  withTmp(({ dir, lockPath }) => {
    const now = Date.now();
    writeLock(lockPath, {
      owner: 'dead', acquired_at: iso(now - 60 * MIN), heartbeat_at: iso(now - 40 * MIN), heartbeat_count: 3,
    });
    const before = snapshot(lockPath);
    // A directory is not appendable — the append handle cannot be opened.
    const a = acquire({ path: lockPath, owner: 'memory-consolidate.md', now, logPath: dir });
    assert.equal(a.status, 'fault');
    assert.equal(a.exitCode, 20);
    assert.ok(existsSync(lockPath), 'the abandoned lock must NOT be removed');
    assertUnchanged(lockPath, before, 'unrecordable reclaim');
  });
});

// ---------------------------------------------------------------------------
// Standing safety properties.
// ---------------------------------------------------------------------------

test('constant drift — 15 minutes heartbeat, 30 minutes age', () => {
  // One number for all four locks.
  assert.equal(ABANDON_HEARTBEAT_MS, 15 * 60 * 1000, 'changing this needs evidence from max_gap_ms');
  assert.equal(ABANDON_AGE_MS, 30 * 60 * 1000, 'the age fallback is 30 minutes');
});

test('the module never writes the digest — routine recovery is SILENT', () => {
  const src = readFileSync(join(HERE, 'lock.mjs'), 'utf8');
  assert.ok(!src.includes('pending-digest'), 'a reclaim never reaches state/pending-digest.md');
});

test('the four lock symbols stay DISJOINT and none is a bare path', () => {
  assert.deepEqual(Object.keys(LOCKS).sort(), ['consolidate', 'ledger', 'self-improve', 'test-all']);
  const paths = Object.values(LOCKS).filter(Boolean).map((p) => p.replace(/\\/g, '/'));
  assert.equal(new Set(paths).size, paths.length, 'no two symbols may resolve to the same file');
});

// The CLI --path gate is production behaviour with a one-line implementation, so it is
// exactly the kind of thing a later 'simplify' pass deletes silently. Both directions
// are pinned: refused by default, honoured only under the explicit opt-in.
test('--path is REFUSED on the live CLI unless NOVA_LOCK_ALLOW_PATH=1', async () => {
  const { spawnSync } = await import('node:child_process');
  const dir = mkdtempSync(join(tmpdir(), 'nova-lock-gate-'));
  try {
    const target = join(dir, 'gated.lock');
    const run = (env) => spawnSync(
      process.execPath,
      [join(HERE, 'lock.mjs'), 'acquire', '--path', target, '--owner', 'gate-test'],
      // Redirect the audit log into the temp dir too: this case spawns the REAL CLI,
      // so without it the suite appends to the production state/locks.log.
      { encoding: 'utf8', env: { ...process.env, NOVA_LOCKS_LOG: join(dir, 'locks.log'), ...env } },
    );

    const refused = run({ NOVA_LOCK_ALLOW_PATH: '' });
    assert.equal(refused.status, 20, '--path must fail CLOSED on the live CLI');
    assert.match(refused.stdout, /tests only/i);
    assert.ok(!existsSync(target), 'a refused --path must not create the lock it named');

    const allowed = run({ NOVA_LOCK_ALLOW_PATH: '1' });
    assert.equal(allowed.status, 0, 'the explicit opt-in must still work, or the suite cannot use it');
    assert.ok(existsSync(target), 'the opt-in path really acquires');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});


test('the test-all symbol resolves to a .test-all.lock under a state/ dir (the main checkout via git)', () => {
  const p = LOCKS['test-all'].split(String.fromCharCode(92)).join('/');
  assert.match(p, /\/state\/\.test-all\.lock$/);
});

test('the ledger symbol resolves to a .ledger.lock under a state/ dir (the main checkout via git)', () => {
  const p = LOCKS.ledger.split(String.fromCharCode(92)).join('/');
  assert.match(p, /\/state\/\.ledger\.lock$/);
});

