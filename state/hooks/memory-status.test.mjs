// memory-status.test.mjs — the nightly job's status log (state/hooks/memory-status.mjs,
// formats §12.8).
// Run: node --test state/hooks/memory-status.test.mjs  (or: node state/hooks/test-all.mjs)
//
// The helper runs as its own process against a throwaway world (memory-test-world.mjs), and the
// tests assert only on what it prints, its exit code and what it writes. A failed night must
// reach the owner as AMBER or RED: each step records its outcome here, health reads it, and when
// health itself cannot run the job writes one RED line in its place. The procedure test checks
// that procedures/memory-consolidate.md calls the helper for every step, in step order.
//
// "Now" is 2026-10-20T03:55:00+08:00 throughout, in a fixed zone eight hours ahead of UTC, with no daylight saving.
// node:test + node:assert only.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';

import { world, run } from './memory-test-world.mjs';

const NOW = '2026-10-20T03:55:00+08:00';
const CLOCK = { NOVA_NOW: NOW, TZ: 'Australia/Perth' };
const status = (w, args) => run(w, args, undefined, { script: 'memory-status.mjs', env: CLOCK });
const rows = (w) => w.state('memory-status.jsonl').split('\n').filter(Boolean).map((l) => JSON.parse(l));

test('record writes one structured row per step: date, step, outcome and a short code, no text', () => {
  const w = world();
  assert.equal(status(w, ['record', '--date', '2026-10-19', '--step', 'lock', '--outcome', 'ok']).status, 0);
  const r = status(w, ['record', '--date', '2026-10-19', '--step', 'retain', '--outcome', 'failed', '--code', 'unavailable']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.stdout, 'memory-status: 2026-10-19 retain failed (unavailable)\n');
  assert.deepEqual(rows(w), [
    { date: '2026-10-19', step: 'lock', outcome: 'ok', code: null, ts: '2026-10-20T03:55:00+08:00' },
    { date: '2026-10-19', step: 'retain', outcome: 'failed', code: 'unavailable', ts: '2026-10-20T03:55:00+08:00' },
  ]);
});

test('record refuses anything outside its grammar, so no free text reaches the file', () => {
  const w = world();
  const bad = [
    ['record', '--date', '2026-10-19', '--step', 'lock'],
    ['record', '--date', '2026-10-19', '--step', 'nonsense', '--outcome', 'ok'],
    ['record', '--date', '2026-10-19', '--step', 'lock', '--outcome', 'fine'],
    ['record', '--date', '19 Oct', '--step', 'lock', '--outcome', 'ok'],
    ['record', '--date', '2026-10-19', '--step', 'retain', '--outcome', 'failed', '--code', 'the owner said to stop'],
    ['record', '--date', '2026-10-19', '--step', 'retain', '--outcome', 'failed', '--code', 'x'.repeat(33)],
    ['record', '--date', '2026-10-19', '--step', 'retain', '--outcome', 'failed', '--extra', 'y'],
    ['frobnicate'],
  ];
  for (const args of bad) {
    const r = status(w, args);
    assert.equal(r.status, 1, `${args.join(' ')}: ${r.stdout}`);
  }
  assert.equal(w.state('memory-status.jsonl'), '', 'nothing written');
});

test('the status file keeps 30 days of rows', () => {
  const w = world();
  writeFileSync(join(w.stateDir, 'memory-status.jsonl'), [
    { date: '2026-09-15', step: 'lock', outcome: 'ok', code: null, ts: '2026-09-16T03:50:00+08:00' },
    { date: '2026-09-25', step: 'lock', outcome: 'ok', code: null, ts: '2026-09-26T03:50:00+08:00' },
  ].map((x) => JSON.stringify(x)).join('\n') + '\nnot json\n');
  assert.equal(status(w, ['record', '--date', '2026-10-19', '--step', 'lock', '--outcome', 'ok']).status, 0);
  assert.deepEqual(rows(w).map((x) => x.date), ['2026-09-25', '2026-10-19']);
});

test("health-down writes the one RED line health would have, straight to the digest", () => {
  const w = world();
  writeFileSync(join(w.stateDir, 'pending-digest.md'), '- [2026-10-20 03:44] Night loop | an earlier line\n');
  const r = status(w, ['health-down', '--step', 'lock']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(w.state('pending-digest.md').split('\n').filter(Boolean), [
    '- [2026-10-20 03:44] Night loop | an earlier line',
    "- [2026-10-20 03:55] Memory | health RED — lock failed, health didn't run",
  ]);
  assert.equal(status(w, ['health-down', '--step', 'whatever']).status, 1, 'only a step name');
  assert.equal(status(w, ['health-down']).status, 1);
  assert.equal(w.state('pending-digest.md').split('\n').filter(Boolean).length, 2);
});

// The nightly procedure records every step, in step order, and names the direct line once.
test('procedures/memory-consolidate.md records each step with the helper, in step order', () => {
  const proc = readFileSync(join(import.meta.dirname, '..', '..', 'procedures', 'memory-consolidate.md'), 'utf8');
  const steps = proc.slice(proc.indexOf('## Steps'), proc.indexOf('## Notes'));
  const order = ['lock', 'capture', 'detector', 'garden', 'garden-merges', 'retire', 'retain', 'health'];
  let at = -1;
  for (const step of order) {
    const i = steps.indexOf(`node state/hooks/memory-status.mjs record --date <D> --step ${step} `);
    assert.ok(i > at, `the ${step} record comes after the one before it`);
    const heading = steps.lastIndexOf('\n### ', i);
    assert.ok(heading >= 0, step);
    at = i;
  }
  const step8 = steps.slice(steps.indexOf('### 8.'));
  assert.match(step8, /node state\/hooks\/memory-status\.mjs health-down --step <step>/, 'step 8 writes the line when health did not run');
  assert.equal((proc.match(/pending-digest\.md/g) || []).length, 2, 'health writes the digest, and step 8 only when health did not run');
});

// ---------------------------------------------------------------------------
// A night that never runs still reaches the owner
// ---------------------------------------------------------------------------

// inject.mjs fires on every UserPromptSubmit, crons included, whether or not the job runs. Once
// a local day, after 06:00, it checks the status log, and a stale one puts one line in the digest.
const prompt = (w, at, text = '[nova-job:email-sweep] Sweep the inbox.') => run(w, [], {
  hook_event_name: 'UserPromptSubmit', session_id: '11111111-2222-4333-8444-555555555555', prompt: text,
}, { script: 'inject.mjs', env: { NOVA_NOW: at, TZ: 'Australia/Perth' } });
const digest = (w) => w.state('pending-digest.md').split('\n').filter(Boolean);
// A night's rows, as the job writes them: the night of `date` runs at 03:50 the next morning.
function ranNight(w, ...dates) {
  const lines = dates.map((date) => {
    const [y, m, d] = date.split('-').map(Number);
    const ts = `${new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10)}T03:50:00+08:00`;
    return JSON.stringify({ date, step: 'lock', outcome: 'ok', code: null, ts });
  });
  writeFileSync(join(w.stateDir, 'memory-status.jsonl'), lines.join('\n') + '\n');
}

test('a prompt after 06:00 with a stale status log writes the AMBER line, once that day', () => {
  const w = world();
  ranNight(w, '2026-10-17', '2026-10-18');
  const first = prompt(w, '2026-10-20T07:10:00+08:00');
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(digest(w), ["- [2026-10-20 07:10] Memory | health AMBER — nightly job hasn't run since 2026-10-18"]);
  assert.equal(prompt(w, '2026-10-20T09:30:00+08:00').status, 0);
  assert.equal(prompt(w, '2026-10-20T21:00:00+08:00').status, 0);
  assert.equal(digest(w).length, 1, 'the same day writes nothing more');
});

test('a fresh status log writes nothing, and nothing is written before 06:00', () => {
  const fresh = world();
  ranNight(fresh, '2026-10-18', '2026-10-19');
  assert.equal(prompt(fresh, '2026-10-20T07:10:00+08:00').status, 0);
  assert.deepEqual(digest(fresh), []);
  const early = world();
  ranNight(early, '2026-10-15');
  assert.equal(prompt(early, '2026-10-20T05:59:00+08:00').status, 0);
  assert.deepEqual(digest(early), [], 'before 06:00 last night may still be running');
  // The first prompt after 06:00 is still that day's check.
  assert.equal(prompt(early, '2026-10-20T06:01:00+08:00').status, 0);
  assert.equal(digest(early).length, 1);
});

test('three or more missed nights write RED', () => {
  const w = world();
  ranNight(w, '2026-10-16');
  assert.equal(prompt(w, '2026-10-20T08:00:00+08:00').status, 0);
  assert.deepEqual(digest(w), ["- [2026-10-20 08:00] Memory | health RED — nightly job hasn't run since 2026-10-16"]);
  // Still broken the next day: that day's check says so again.
  assert.equal(prompt(w, '2026-10-21T08:00:00+08:00').status, 0);
  assert.equal(digest(w)[1], "- [2026-10-21 08:00] Memory | health RED — nightly job hasn't run since 2026-10-16");
});

test("the same day's line is not written twice, even when the stamp is lost", () => {
  const w = world();
  ranNight(w, '2026-10-18');
  assert.equal(prompt(w, '2026-10-20T07:00:00+08:00').status, 0);
  writeFileSync(join(w.stateDir, '.memory-nightly-watch.json'), '{}\n');
  assert.equal(prompt(w, '2026-10-20T07:05:00+08:00').status, 0);
  assert.equal(digest(w).length, 1);
});

test("the nightly job's own late firing is not judged before it runs", () => {
  const w = world();
  ranNight(w, '2026-10-18');
  assert.equal(prompt(w, '2026-10-20T06:20:00+08:00', '[nova-job:memory-consolidate] POINTER — Nightly memory consolidation.').status, 0);
  assert.deepEqual(digest(w), []);
  ranNight(w, '2026-10-18', '2026-10-19');
  assert.equal(prompt(w, '2026-10-20T07:40:00+08:00').status, 0);
  assert.deepEqual(digest(w), [], 'the run it fired is recorded by the next prompt');
});

// With no status log, the job has not run since the first day capture filed an episode under. A
// world with no episode, like a fresh test world, has nothing to judge.
const ROUND = (date) => `## ${date}T02:00:00.000Z  [prov:owner-observed] [channel:telegram] [id:e-cccc3333-${date.replace(/-/g, '')}0000]\nOwner: Hello.\nNova: Hi.\nsession: cccc3333 · queued: no\n`;

test('with no status log, the first day captured dates it; with no episode, nothing is judged', () => {
  const w = world();
  w.episodes('2026-10-15', ROUND('2026-10-15'));
  w.episodes('2026-10-16', ROUND('2026-10-16'));
  assert.equal(prompt(w, '2026-10-20T07:00:00+08:00').status, 0);
  assert.deepEqual(digest(w), ["- [2026-10-20 07:00] Memory | health RED — nightly job hasn't run since 2026-10-15"]);
  // Capture's first day is today: its night has not come yet.
  const same = world();
  same.episodes('2026-10-20', ROUND('2026-10-20'));
  assert.equal(prompt(same, '2026-10-20T07:00:00+08:00').status, 0);
  assert.deepEqual(digest(same), []);
  const fresh = world();
  assert.equal(prompt(fresh, '2026-10-20T07:00:00+08:00').status, 0);
  assert.deepEqual(digest(fresh), []);
});

test('record exits non-zero, printing no success, when its write fails', () => {
  const w = world();
  // The state folder is a file, so nothing can be written under it.
  const blocked = join(w.root, 'not-a-folder');
  writeFileSync(blocked, 'x');
  const r = run(w, ['record', '--date', '2026-10-19', '--step', 'lock', '--outcome', 'ok'], undefined,
    { script: 'memory-status.mjs', env: { ...CLOCK, NOVA_STATE_DIR: blocked } });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /2026-10-19 lock ok/);
  assert.match(r.stdout, /^memory-status: write failed, nothing recorded/m);
});

// The day's stamp follows the digest line, never runs ahead of it.
const events = (w) => w.state('memory-events.jsonl').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  .filter((e) => e.type === 'nightly-watch');

test('a digest that cannot be written stamps nothing, so a later prompt that day writes the line', () => {
  const w = world();
  ranNight(w, '2026-10-18');
  // A folder where the digest file goes: no line can be appended to it.
  const pending = join(w.stateDir, 'pending-digest.md');
  mkdirSync(pending);
  assert.equal(prompt(w, '2026-10-20T07:00:00+08:00').status, 0);
  assert.equal(existsSync(join(w.stateDir, '.memory-nightly-watch.json')), false, 'nothing stamped');
  assert.deepEqual(events(w).map((e) => e.level), ['failed'], 'the event says the line was not written');
  rmSync(pending, { recursive: true });
  assert.equal(prompt(w, '2026-10-20T09:00:00+08:00').status, 0);
  assert.deepEqual(digest(w), ["- [2026-10-20 09:00] Memory | health AMBER — nightly job hasn't run since 2026-10-18"]);
  assert.deepEqual(events(w).map((e) => e.level), ['failed', 'AMBER']);
  assert.equal(prompt(w, '2026-10-20T10:00:00+08:00').status, 0);
  assert.equal(digest(w).length, 1, 'then stamped: the same day writes nothing more');
});

// The round-4 light check: a digest that stays unwritable is tried at most once an hour, so every
// prompt in between neither re-runs the check nor logs another failure.
test('while the digest stays unwritable, the watch tries again at most once an hour', () => {
  const w = world();
  ranNight(w, '2026-10-18');
  const pending = join(w.stateDir, 'pending-digest.md');
  mkdirSync(pending);
  for (const at of ['07:00', '07:20', '07:59']) assert.equal(prompt(w, `2026-10-20T${at}:00+08:00`).status, 0);
  assert.deepEqual(events(w).map((e) => e.level), ['failed'], 'one try in the first hour');
  assert.equal(prompt(w, '2026-10-20T08:01:00+08:00').status, 0);
  assert.deepEqual(events(w).map((e) => e.level), ['failed', 'failed'], 'tried again after an hour');
  rmSync(pending, { recursive: true });
  assert.equal(prompt(w, '2026-10-20T08:30:00+08:00').status, 0);
  assert.equal(existsSync(pending), false, 'still backing off: nothing written');
  assert.equal(prompt(w, '2026-10-20T09:05:00+08:00').status, 0);
  assert.deepEqual(digest(w), ["- [2026-10-20 09:05] Memory | health AMBER — nightly job hasn't run since 2026-10-18"]);
  assert.deepEqual(events(w).map((e) => e.level), ['failed', 'failed', 'AMBER']);
});

// The hook has five seconds. The watch itself runs no git; the one call allowed is nova-config.mjs
// finding the main checkout (`rev-parse --git-common-dir`), which every module shares.
test('with no status log, the watch runs no git of its own', () => {
  const w = world();
  w.episodes('2026-10-15', ROUND('2026-10-15'));
  const trace = join(w.root, 'git-trace.log');
  const r = run(w, [], {
    hook_event_name: 'UserPromptSubmit', session_id: '11111111-2222-4333-8444-555555555555', prompt: '[nova-job:email-sweep] Sweep the inbox.',
  }, { script: 'inject.mjs', env: { NOVA_NOW: '2026-10-20T07:00:00+08:00', TZ: 'Australia/Perth', GIT_TRACE: trace } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(digest(w).length, 1);
  const calls = (existsSync(trace) ? readFileSync(trace, 'utf8') : '').split(/\r?\n/).filter((l) => /trace: (?:built-in|exec): git /.test(l));
  assert.deepEqual(calls.filter((l) => !/git rev-parse --path-format=absolute --git-common-dir/.test(l)), [], 'no git call of the watch');
});
