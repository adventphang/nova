// consolidate.test.mjs — the nightly path of apply.mjs: retire-queue DELETEs only (formats
// §3.1), and the store's first run (--init). Capture's tests are
// in capture.test.mjs, the turn classifier's in memory-turns.test.mjs, /remember's in
// memory-lifecycle, memory-anchor and scrub.precision.
// Run: node --test state/hooks/consolidate.test.mjs
//
// Drives apply.mjs against a THROWAWAY store + state dir under the OS temp dir. NEVER touches the
// live store: every test points the modules at a tmp dir via the documented env overrides.
// node:test + node:assert only.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

import { evaluate, standingContradiction, reviewLine, retireKey, markSuperseded } from './apply.mjs';
import { commitPostdatesNote } from './memory-git.mjs';
import { parseNote } from './memory-notes.mjs';
import { testTemp } from './test-temp.mjs';
import { makeNote } from './memory-test-world.mjs';

// ---------------------------------------------------------------------------
// The index, through the CLI against a THROWAWAY store (no live writes).
// ---------------------------------------------------------------------------

test('an index-only rebuild (zero note writes) is COMMITTED — clean tree, not left dirty', () => {
  // Regression for the first-night standardisation edge case: the rebuild changed
  // MEMORY.md while wrote=0, and the commit was gated on wrote>0, so it left the index
  // dirty-but-uncommitted. Fix: commit on (wrote>0 || indexChanged).
  const root = testTemp('nova-idxcommit-');
  const store = join(root, 'memory');
  const stateDir = join(root, 'state');
  const transcripts = join(root, 'transcripts');
  mkdirSync(join(store, 'episodic'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(transcripts, { recursive: true });
  writeFileSync(join(store, 'always-commit.md'),
    makeNote('always-commit', { description: 'commit finished work autonomously' }));
  // STALE on-disk index — differs from what the rebuild will produce.
  writeFileSync(join(store, 'MEMORY.md'), '# Memory Index\n\n- [stale](stale.md) — out of date\n');
  const g = (...a) => spawnSync('git', ['-C', store, ...a], { encoding: 'utf8' });
  g('init', '-q'); g('config', 'user.email', 't@e.x'); g('config', 'user.name', 't');
  g('add', '--', 'always-commit.md', 'MEMORY.md'); g('commit', '-q', '-m', 'seed');

  const deltaFile = join(root, 'deltas.json');
  writeFileSync(deltaFile, JSON.stringify([{ op: 'NOOP', target_slug: 'x' }]));
  const env = { ...process.env, NOVA_STORE: store, NOVA_STATE_DIR: stateDir }; // NO NOVA_NO_COMMIT
  const res = spawnSync(process.execPath,
    [join(import.meta.dirname, 'apply.mjs'), '--deltas', deltaFile, '--date', '2026-06-19'],
    { encoding: 'utf8', env });
  assert.equal(res.status, 0);
  const idx = readFileSync(join(store, 'MEMORY.md'), 'utf8');
  assert.equal(idx, '# Memory core\n', 'index was rebuilt from the real notes (a lesson of hers is pushed, never in core)');
  assert.match(readFileSync(join(store, 'RULINGS.md'), 'utf8'), /^# Standing rulings$/m, 'the rulings sheet is rebuilt too');
  const status = spawnSync('git', ['-C', store, 'status', '--porcelain'], { encoding: 'utf8' });
  assert.equal(status.stdout.trim(), '', 'index-only rebuild must be committed, leaving a clean tree');
});

// ---------------------------------------------------------------------------
// Idle-night no-op.
// ---------------------------------------------------------------------------

test('a NOOP-only real apply leaves MEMORY.md byte-identical (no idle-night drift)', () => {
  const root = testTemp('nova-noop-');
  const store = join(root, 'memory');
  const epi = join(store, 'episodic');
  const stateDir = join(root, 'state');
  mkdirSync(epi, { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  // One active note whose rebuilt index line we pre-write byte-identically.
  writeFileSync(join(store, 'a-note.md'),
    makeNote('a-note', { description: 'a hook', updated: '2026-06-10' }));
  const indexBytes = '# Memory core\n';
  writeFileSync(join(store, 'MEMORY.md'), indexBytes);
  const deltaFile = join(root, 'd.json');
  writeFileSync(deltaFile, JSON.stringify([{ op: 'NOOP', target_slug: 'a-note' }]));
  const env = { ...process.env, NOVA_STORE: store, NOVA_STATE_DIR: stateDir, NOVA_NO_COMMIT: '1' };
  const res = spawnSync(process.execPath,
    [join(import.meta.dirname, 'apply.mjs'), '--deltas', deltaFile, '--date', '2026-06-19'],
    { encoding: 'utf8', env });
  assert.equal(res.status, 0);
  // The index file on disk is byte-identical (skip-when-identical guard => true no-op).
  assert.equal(readFileSync(join(store, 'MEMORY.md'), 'utf8'), indexBytes, 'idle night leaves MEMORY.md untouched');
});

// ---------------------------------------------------------------------------
// Store helpers.
// ---------------------------------------------------------------------------

function trustedStore(notes = {}) {
  const root = testTemp('nova-remember-');
  const store = join(root, 'memory');
  const stateDir = join(root, 'state');
  mkdirSync(join(store, 'episodic'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(store, 'MEMORY.md'), '# Memory Index\n');
  // A note of Nova's by default; an owner-stated one is an anchored reference ruling, so it sits
  // on the rulings sheet.
  for (const [slug, fm] of Object.entries(notes)) {
    const owner = fm.provenance === 'owner-stated';
    writeFileSync(join(store, `${slug}.md`), makeNote(slug, {
      description: fm.description || 'a hook', status: fm.status || 'active', pinned: fm.pinned ? 'true' : 'false',
      updated: fm.updated || '2026-06-10', body: 'old body',
      ...(owner ? { provenance: 'owner-stated', kind: 'reference', type: 'reference', ruling: 'keep this rule exactly as it stands', anchor: 'transcript' } : {}),
    }));
  }
  return { root, store, stateDir };
}

// What Nova has resident: core and the rulings sheet.
const resident = (t) => ['MEMORY.md', 'RULINGS.md'].map((f) => (existsSync(join(t.store, f)) ? readFileSync(join(t.store, f), 'utf8') : '')).join('\n');

function runApply(t, args, input, extraEnv = {}) {
  const env = { ...process.env, NOVA_STORE: t.store, NOVA_STATE_DIR: t.stateDir, NOVA_TRANSCRIPT_DIR: t.root, NOVA_NO_COMMIT: '1', ...extraEnv };
  return spawnSync(process.execPath, [join(import.meta.dirname, 'apply.mjs'), ...args],
    { encoding: 'utf8', env, input });
}

// --- nothing nightly authors a rule ----------------------------------------------------------

test('evaluate: NOOP passes through, a bad slug and an unknown op go to review', () => {
  const d = evaluate([{ op: 'NOOP', target_slug: 'x' }, { op: 'DELETE', target_slug: 'Cron_Fire' }, { op: 'MERGE', target_slug: 'x' }], new Map(), '2026-10-05');
  assert.deepEqual(d.map((x) => x.verdict), ['noop', 'review', 'review']);
  assert.match(d[1].reason, /invalid or missing target_slug/);
  assert.match(d[2].reason, /unknown op/);
});

test('a nightly ADD or UPDATE delta is rejected to review; retire-queue DELETEs in the same file still apply', () => {
  const repo = fixtureRepo();
  const t = trustedStore({ 'old-rule': {}, 'quiet-cron-runs': { description: 'Stay silent on cron runs' } });
  const before = readFileSync(join(t.store, 'quiet-cron-runs.md'), 'utf8');
  // An owner-stated rule cited to an episode: the nightly path still never authors it.
  writeFileSync(join(t.store, 'episodic', '2026-10-02.md'),
    '## 2026-10-02T06:22:00.000Z  [prov:owner-observed] [channel:telegram] [id:e-test0001-000000000001]\n' +
    'Owner: Widen the inbox watch to include the dentist mail.\n' +
    'Nova: Will do.\n' +
    'session: test0001 · queued: no\n');
  const graduating = { provenance: 'owner-stated', channel: 'telegram', corroboration: ['e-test0001-000000000001'], type: 'feedback' };
  const res = applyRetire(t, repo, [
    { op: 'ADD', target_slug: 'dentist-mail', rule_text: 'widen the inbox watch to include the dentist mail', description: 'widen the inbox watch', ...graduating },
    { op: 'UPDATE', target_slug: 'quiet-cron-runs', rule_text: 'send every cron run to the digest', description: 'loud crons', ...graduating },
    retireRow('old-rule', repo.onMain),
  ]);
  assert.equal(res.status, 0, res.stdout);
  assert.match(res.stdout, /applied=1 review=2 noop=0; notes written=1/);
  assert.match(res.stdout, /apply: retired 1: old-rule/);
  assert.equal(existsSync(join(t.store, 'dentist-mail.md')), false, 'no note is added');
  assert.equal(readFileSync(join(t.store, 'quiet-cron-runs.md'), 'utf8'), before, 'no note is rewritten');
  assert.match(readFileSync(join(t.store, 'old-rule.md'), 'utf8'), /status: superseded/);
  const review = readFileSync(join(t.stateDir, 'memory-review.md'), 'utf8');
  assert.match(review, /ADD dentist-mail — nightly ADD is never applied: nothing nightly authors a rule/);
  assert.match(review, /UPDATE quiet-cron-runs — nightly UPDATE is never applied/);
  assert.equal(existsSync(join(t.stateDir, '.consolidate-cooling.jsonl')), false, 'there is no cooling ledger');
});

test('a nightly dry run prints the decisions and writes nothing', () => {
  const repo = fixtureRepo();
  const t = trustedStore({ 'old-rule': {} });
  const f = join(t.root, 'd.json');
  writeFileSync(f, JSON.stringify([{ op: 'ADD', target_slug: 'new-rule', rule_text: 'x' }, retireRow('old-rule', repo.onMain)]));
  const q = join(t.root, 'q.jsonl');
  writeFileSync(q, JSON.stringify({ date: '2026-10-02', note: 'old-rule', reason: 'x', superseded_by_commit: repo.onMain }) + '\n');
  const res = runApply(t, ['--deltas', f, '--retire-queue', q, '--dry-run', '--date', '2026-10-03'], undefined, { NOVA_REPO_DIR: repo.dir });
  assert.equal(res.status, 0, res.stdout);
  assert.match(res.stdout, /^# applied=1 review=1 noop=0$/m);
  assert.match(res.stdout, /^RETIRE {2}old-rule/m);
  assert.match(res.stdout, /^REVIEW {2}new-rule {2}nightly ADD is never applied/m);
  assert.match(readFileSync(join(t.store, 'old-rule.md'), 'utf8'), /status: active/);
  assert.equal(existsSync(join(t.stateDir, 'memory-review.md')), false);
});

test('standingContradiction requires a shared ACTION token (no false-positive on topic overlap)', () => {
  const notes = [{ slug: 'quiet-cron-runs', name: 'Quiet cron runs', description: 'Never send background cron runs to the owner digest; surface only new info or errors', status: 'active', pinned: true, subject: 'cron-runs' }];
  assert.ok(standingContradiction('always send background cron runs to the owner digest', notes, 'loud-cron-runs', 'cron-runs'));
  assert.equal(standingContradiction('always send background cron runs to the owner digest', notes, 'quiet-cron-runs', 'cron-runs'), null, 'the note itself is excluded');
  assert.equal(standingContradiction('widen the inbox watch to include the dentist mail', notes, 'dentist-mail', 'cron-runs'), null);
  assert.equal(standingContradiction('always send background cron runs to the owner digest', [{ ...notes[0], pinned: false, provenance: 'self' }], 'x', 'cron-runs'), null, 'only a standing note counts');
});

// --- automatic retire: a note superseded by a merged file fix ------------------------------

function git(dir, ...args) {
  const r = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

// A throwaway repo standing in for Nova's: `onMain` is a commit on main, `offMain` a commit
// that only a side branch has.
function fixtureRepo() {
  const dir = testTemp('nova-retire-repo-');
  git(dir, 'init', '-q', '-b', 'main');
  writeFileSync(join(dir, 'a.txt'), 'a');
  git(dir, 'add', 'a.txt');
  git(dir, 'commit', '-q', '-m', 'fix: a file now governs it');
  const onMain = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'checkout', '-q', '-b', 'side');
  writeFileSync(join(dir, 'b.txt'), 'b');
  git(dir, 'add', 'b.txt');
  git(dir, 'commit', '-q', '-m', 'side work');
  const offMain = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'checkout', '-q', 'main');
  return { dir, onMain, offMain };
}

const retireRow = (slug, commit) => ({
  op: 'DELETE', target_slug: slug, rule_text: 'old rule', provenance: 'self', channel: null,
  corroboration: [], reason: 'procedures/x.md now governs this', superseded_by_commit: commit,
});

// The taken retire-queue file the Night loop wrote: one row per delta that names a commit,
// unless the test passes its own `queue` (an empty one models a forged delta).
function applyRetire(t, repo, rows, queue) {
  const f = join(t.root, 'retire.json');
  writeFileSync(f, JSON.stringify(rows));
  const q = join(t.root, '.memory-retire-queue.2026-10-03.taken.jsonl');
  const queueRows = queue || rows.filter((r) => r.superseded_by_commit)
    .map((r) => ({ date: '2026-10-02', note: r.target_slug, reason: r.reason, superseded_by_commit: r.superseded_by_commit }));
  writeFileSync(q, queueRows.map((r) => JSON.stringify(r)).join('\n') + (queueRows.length ? '\n' : ''));
  return runApply(t, ['--deltas', f, '--retire-queue', q, '--date', '2026-10-03'], undefined, { NOVA_REPO_DIR: repo.dir });
}

test('retire: a commit on main retires an unpinned note, kept on disk and dropped from the index', () => {
  const repo = fixtureRepo();
  // The owner's rulings, so both are resident on the rulings sheet (formats §8.1).
  const t = trustedStore({ 'old-rule': { description: 'old rule hook', provenance: 'owner-stated' }, 'keep-me': { description: 'keep hook', provenance: 'owner-stated' } });
  const res = applyRetire(t, repo, [retireRow('old-rule', repo.onMain)]);
  assert.equal(res.status, 0, res.stdout);
  assert.match(res.stdout, /apply: retired 1: old-rule/);
  assert.match(readFileSync(join(t.store, 'old-rule.md'), 'utf8'), /status: superseded/);
  const index = resident(t);
  assert.doesNotMatch(index, /old-rule/);
  assert.match(index, /keep-me/);
  assert.equal(existsSync(join(t.stateDir, 'memory-review.md')), false, 'nothing for the owner');
});

// A hand-edited note: a known kind, but no status line (it reads as active).
const BARE_BODY = 'Always commit small.\nstatus: active\nA body line that merely reads like a key.\n';
const bareNote = (slug) => `---\nname: ${slug}\ndescription: hand-edited hook for ${slug}\nmetadata:\n  type: feedback\n  kind: lesson\n  subject: commits\n  provenance: self\n  note_source: hand\n---\n${BARE_BODY}`;

test('retire: a note with no status line is retired for real, and stays out of the index on the next run', () => {
  const repo = fixtureRepo();
  const t = trustedStore({ 'keep-me': { description: 'keep hook', provenance: 'owner-stated' } });
  writeFileSync(join(t.store, 'always-commit.md'), bareNote('always-commit'));
  assert.equal(parseNote(readFileSync(join(t.store, 'always-commit.md'), 'utf8')).meta.status, 'active', 'read as active');
  const res = applyRetire(t, repo, [retireRow('always-commit', repo.onMain)]);
  assert.equal(res.status, 0, res.stdout);
  assert.match(res.stdout, /apply: retired 1: always-commit/);
  const after = readFileSync(join(t.store, 'always-commit.md'), 'utf8');
  const parsed = parseNote(after);
  assert.equal(parsed.meta.status, 'superseded', 'the file itself now parses as superseded');
  assert.equal(parsed.meta.updated, '2026-10-03');
  assert.equal(parsed.body, BARE_BODY, 'body untouched, including its status: active line');
  assert.match(after, /note_source: hand/, 'the other metadata survives');
  assert.doesNotMatch(resident(t), /always-commit/);
  // A later consolidation with no deltas must not put it back.
  const f = join(t.root, 'none.json');
  writeFileSync(f, '[]');
  const again = runApply(t, ['--deltas', f, '--date', '2026-10-04']);
  assert.equal(again.status, 0, again.stdout + again.stderr);
  const index = resident(t);
  assert.doesNotMatch(index, /always-commit/);
  assert.match(index, /keep-me/);
});

test('markSuperseded: edits the frontmatter only, in every note shape', () => {
  const body = 'Body.\nstatus: active\n';
  // existing status and updated lines are rewritten in place
  const a = markSuperseded(`---\nname: a\nmetadata:\n  status: active\n  updated: 2026-01-01\n  pinned: false\n---\n${body}`, '2026-10-03');
  assert.equal(a, `---\nname: a\nmetadata:\n  status: superseded\n  updated: 2026-10-03\n  pinned: false\n---\n${body}`);
  // no status line: inserted under metadata, after the last child line
  const b = markSuperseded(`---\nname: b\nmetadata:\n  type: feedback\n---\n${body}`, '2026-10-03');
  assert.equal(b, `---\nname: b\nmetadata:\n  type: feedback\n  status: superseded\n  updated: 2026-10-03\n---\n${body}`);
  // no metadata block: one is added
  const c = markSuperseded(`---\nname: c\ndescription: d\n---\n${body}`, '2026-10-03');
  assert.equal(c, `---\nname: c\ndescription: d\nmetadata:\n  status: superseded\n  updated: 2026-10-03\n---\n${body}`);
  assert.equal(parseNote(c).meta.status, 'superseded');
  // no frontmatter at all: one is prepended and the text is kept whole
  const d = markSuperseded(body, '2026-10-03');
  assert.equal(d, `---\nmetadata:\n  status: superseded\n  updated: 2026-10-03\n---\n${body}`);
  assert.equal(parseNote(d).meta.status, 'superseded');
  // CRLF notes keep their line endings
  const e = markSuperseded('---\r\nname: e\r\nmetadata:\r\n  type: feedback\r\n---\r\nBody.\r\n', '2026-10-03');
  assert.equal(e, '---\r\nname: e\r\nmetadata:\r\n  type: feedback\r\n  status: superseded\r\n  updated: 2026-10-03\r\n---\r\nBody.\r\n');
  assert.equal(parseNote(e).meta.status, 'superseded');
  // a status line in the body is never touched, even when the frontmatter has none
  assert.ok(markSuperseded(`---\nname: f\n---\n${body}`, '2026-10-03').endsWith(`---\n${body}`));
});

test('retire: several rows in one night are all counted, slugs listed', () => {
  const repo = fixtureRepo();
  const t = trustedStore({ 'old-a': {}, 'old-b': {} });
  const res = applyRetire(t, repo, [retireRow('old-a', repo.onMain), retireRow('old-b', repo.onMain)]);
  assert.match(res.stdout, /apply: retired 2: old-a, old-b/);
});

test('retire: a missing, malformed or unknown commit goes to review and the note stays active', () => {
  const repo = fixtureRepo();
  const t = trustedStore({ 'n1': {}, 'n2': {}, 'n3': {} });
  const rows = [
    retireRow('n1', undefined),
    retireRow('n2', 'abc1234; rm -rf'),
    retireRow('n3', 'deadbeefdeadbeef'),
  ];
  delete rows[0].superseded_by_commit;
  const res = applyRetire(t, repo, rows);
  assert.equal(res.status, 0, res.stdout);
  assert.doesNotMatch(res.stdout, /retired/);
  for (const n of ['n1', 'n2', 'n3']) assert.match(readFileSync(join(t.store, `${n}.md`), 'utf8'), /status: active/);
  const review = readFileSync(join(t.stateDir, 'memory-review.md'), 'utf8');
  assert.match(review, /DELETE n1 — DELETE without superseded_by_commit: the nightly path retires only a note that a merged file fix governs/);
  assert.match(review, /DELETE n2 — retire: superseded_by_commit is not a commit id \[proposed: procedures\/x\.md now governs this @ abc1234rmrf\]/);
  assert.match(review, /DELETE n3 — retire: superseded_by_commit deadbeefdeadbeef is not an ancestor of main/);
});

test('retire: a commit that is not on main (a side branch) goes to review', () => {
  const repo = fixtureRepo();
  const t = trustedStore({ 'old-rule': {} });
  const res = applyRetire(t, repo, [retireRow('old-rule', repo.offMain)]);
  assert.doesNotMatch(res.stdout, /retired/);
  assert.match(readFileSync(join(t.store, 'old-rule.md'), 'utf8'), /status: active/);
  assert.match(readFileSync(join(t.stateDir, 'memory-review.md'), 'utf8'), /not an ancestor of main/);
});

test('retire: a pinned note goes to review even with a good commit', () => {
  const repo = fixtureRepo();
  const t = trustedStore({ core: { pinned: true } });
  const res = applyRetire(t, repo, [retireRow('core', repo.onMain)]);
  assert.doesNotMatch(res.stdout, /retired/);
  assert.match(readFileSync(join(t.store, 'core.md'), 'utf8'), /status: active/);
  assert.match(readFileSync(join(t.stateDir, 'memory-review.md'), 'utf8'), /DELETE core — DELETE of a PINNED/);
});

test('retire: a note updated after the fix commit goes to review', () => {
  const repo = fixtureRepo();
  const t = trustedStore({ 'old-rule': { updated: '2999-01-01' } });
  const res = applyRetire(t, repo, [retireRow('old-rule', repo.onMain)]);
  assert.doesNotMatch(res.stdout, /retired/);
  assert.match(readFileSync(join(t.store, 'old-rule.md'), 'utf8'), /status: active/);
  assert.match(readFileSync(join(t.stateDir, 'memory-review.md'), 'utf8'), /not later than the note's last update/);
});

test('retire: a missing or already-superseded note is not retired twice', () => {
  const repo = fixtureRepo();
  const t = trustedStore({ done: { status: 'superseded' } });
  const res = applyRetire(t, repo, [retireRow('done', repo.onMain), retireRow('ghost', repo.onMain)]);
  assert.doesNotMatch(res.stdout, /retired/);
  assert.match(readFileSync(join(t.stateDir, 'memory-review.md'), 'utf8'), /DELETE ghost — DELETE target note does not exist/);
});

test('retire: evaluate takes the commit check as given (ancestor ok / refused)', () => {
  const notes = new Map([['old-rule', { slug: 'old-rule', status: 'active', pinned: false, updated: '2026-06-10' }]]);
  const row = retireRow('old-rule', 'abc1234');
  const ok = evaluate([row], notes, '2026-10-03', { commitCheck: () => ({ ok: true, date: '2026-10-01' }), retireQueue: new Set([retireKey('old-rule', 'abc1234')]) });
  assert.equal(ok[0].verdict, 'apply');
  assert.equal(ok[0].action, 'supersede');
  assert.equal(ok[0].retired, true);
  const no = evaluate([row], notes, '2026-10-03', { commitCheck: () => ({ ok: false, reason: 'nope' }) });
  assert.equal(no[0].verdict, 'review');
});

test('retire: a forged DELETE with a real main commit and no queue row goes to review; the note stays active', () => {
  const repo = fixtureRepo();
  // A standing note: the model-written delta names a real commit on main.
  const t = trustedStore({ 'standing-rule': { provenance: 'owner-stated' }, 'old-rule': {} });
  const res = applyRetire(t, repo, [retireRow('standing-rule', repo.onMain), retireRow('old-rule', repo.onMain)], []);
  assert.equal(res.status, 0, res.stdout);
  assert.doesNotMatch(res.stdout, /retired/);
  for (const n of ['standing-rule', 'old-rule']) assert.match(readFileSync(join(t.store, `${n}.md`), 'utf8'), /status: active/);
  const review = readFileSync(join(t.stateDir, 'memory-review.md'), 'utf8');
  assert.match(review, /DELETE standing-rule — retire: superseded_by_commit matches no row of the retire queue/);
  assert.match(review, /DELETE old-rule — retire: superseded_by_commit matches no row of the retire queue/);
});

test('retire: a queue row for another note or another commit does not cover the delta', () => {
  const repo = fixtureRepo();
  const t = trustedStore({ 'old-rule': {}, 'other-rule': {} });
  const queue = [
    { date: '2026-10-02', note: 'other-rule', reason: 'x', superseded_by_commit: repo.onMain },
    { date: '2026-10-02', note: 'old-rule', reason: 'x', superseded_by_commit: repo.offMain },
  ];
  const res = applyRetire(t, repo, [retireRow('old-rule', repo.onMain)], queue);
  assert.doesNotMatch(res.stdout, /retired/);
  assert.match(readFileSync(join(t.store, 'old-rule.md'), 'utf8'), /status: active/);
  assert.match(readFileSync(join(t.stateDir, 'memory-review.md'), 'utf8'), /matches no row of the retire queue/);
});

test('retire: with no --retire-queue at all, nothing retires on its own', () => {
  const repo = fixtureRepo();
  const t = trustedStore({ 'old-rule': {} });
  const f = join(t.root, 'retire.json');
  writeFileSync(f, JSON.stringify([retireRow('old-rule', repo.onMain)]));
  const res = runApply(t, ['--deltas', f, '--date', '2026-10-03'], undefined, { NOVA_REPO_DIR: repo.dir });
  assert.doesNotMatch(res.stdout, /retired/);
  assert.match(readFileSync(join(t.store, 'old-rule.md'), 'utf8'), /status: active/);
});

test('retire: a note updated on the day of the fix goes to review (day granularity cannot order them)', () => {
  const repo = fixtureRepo();
  const fixDay = git(repo.dir, 'show', '-s', '--format=%cI', repo.onMain).slice(0, 10);
  const t = trustedStore({ 'same-day': { updated: fixDay }, 'earlier': { updated: '2020-01-01' } });
  const res = applyRetire(t, repo, [retireRow('same-day', repo.onMain), retireRow('earlier', repo.onMain)]);
  assert.match(res.stdout, /apply: retired 1: earlier/);
  assert.match(readFileSync(join(t.store, 'same-day.md'), 'utf8'), /status: active/);
  assert.match(readFileSync(join(t.stateDir, 'memory-review.md'), 'utf8'), /DELETE same-day — retire: .*not later than the note's last update/);
});

test('retire: commitPostdatesNote compares instants when the note carries a time, days otherwise', () => {
  const chk = { ok: true, date: '2026-10-03', iso: '2026-10-03T05:00:00+01:00' };
  assert.equal(commitPostdatesNote(chk, '2026-10-03T04:00:00+01:00'), true, 'fix after the save');
  assert.equal(commitPostdatesNote(chk, '2026-10-03T06:00:00+01:00'), false, 'save after the fix');
  assert.equal(commitPostdatesNote(chk, '2026-10-03T05:00:00+01:00'), false, 'same instant is not later');
  assert.equal(commitPostdatesNote(chk, '2026-10-02'), true, 'a later day');
  assert.equal(commitPostdatesNote(chk, '2026-10-03'), false, 'the same day');
  assert.equal(commitPostdatesNote(chk, '2026-10-04'), false, 'an earlier day');
  assert.equal(commitPostdatesNote({ ok: true, date: null, iso: null }, '2026-10-02'), false, 'no commit date');
  assert.equal(commitPostdatesNote(chk, null), true, 'a note with no date');
});

// --- injection through the index and the frontmatter ----------------------------------------

test('reviewLine is the plain line when a delta carries no reason', () => {
  assert.equal(reviewLine({ op: 'ADD', slug: 's', reason: 'why', delta: {} }, '2026-10-03'), '- [2026-10-03] ADD s — why');
});

// ---------------------------------------------------------------------------
// --init: the store's first run (the bootstrap's memory-init).
// ---------------------------------------------------------------------------

function initRun(store, extraEnv = {}) {
  const root = join(store, '..');
  const env = { ...process.env, NOVA_STORE: store, NOVA_STATE_DIR: join(root, 'state'), NOVA_TRANSCRIPT_DIR: root, ...extraEnv };
  delete env.NOVA_NO_COMMIT;
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
  return spawnSync(process.execPath, [join(import.meta.dirname, 'apply.mjs'), '--init'], { encoding: 'utf8', env });
}

test('--init makes a missing store a repo on main with .gitignore, MEMORY.md and RULINGS.md, committed', () => {
  const store = join(testTemp('nova-init-'), 'memory');
  const first = initRun(store);
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.equal(first.stdout.trim(), `apply: store initialised ${store}`);
  assert.equal(readFileSync(join(store, '.gitignore'), 'utf8'), 'episodic/\n');
  assert.equal(readFileSync(join(store, 'MEMORY.md'), 'utf8'), '# Memory core\n');
  assert.match(readFileSync(join(store, 'RULINGS.md'), 'utf8'), /^# Standing rulings\n\nThe owner's rulings/);
  assert.equal(git(store, 'log', '--format=%s'), 'memory: init');
  assert.equal(git(store, 'symbolic-ref', '--short', 'HEAD'), 'main');
  assert.equal(git(store, 'ls-files'), '.gitignore\nMEMORY.md\nRULINGS.md');
  assert.equal(git(store, 'status', '--porcelain'), '', 'nothing left uncommitted');
});

test('--init is idempotent: a ready store prints ready and changes nothing', () => {
  const store = join(testTemp('nova-init-'), 'memory');
  assert.equal(initRun(store).status, 0);
  const head = git(store, 'rev-parse', 'HEAD');
  const again = initRun(store);
  assert.equal(again.status, 0, again.stdout);
  assert.equal(again.stdout.trim(), `apply: store ready ${store}`);
  assert.equal(git(store, 'rev-parse', 'HEAD'), head, 'no new commit');
});

test('--init finishes a half-made store: an existing folder with notes, or a repo missing a file', () => {
  const store = join(testTemp('nova-init-'), 'memory');
  mkdirSync(store, { recursive: true });
  writeFileSync(join(store, 'tom-okoro-dentist.md'), makeNote('tom-okoro-dentist', {
    kind: 'people', type: 'reference', provenance: 'owner-stated', ruling: 'Tom Okoro sees the dentist on Tuesdays', anchor: 'transcript',
    description: 'Tom Okoro sees the dentist on Tuesdays.',
  }));
  writeFileSync(join(store, '.gitignore'), 'scratch/');
  const res = initRun(store);
  assert.equal(res.stdout.trim(), `apply: store initialised ${store}`);
  assert.equal(readFileSync(join(store, '.gitignore'), 'utf8'), 'scratch/\nepisodic/\n', 'an existing .gitignore is kept and extended');
  assert.match(readFileSync(join(store, 'RULINGS.md'), 'utf8'), /\(tom-okoro-dentist\.md\)/, 'the sheet is rendered from the notes it holds');
  rmSync(join(store, 'RULINGS.md'));
  git(store, 'commit', '-q', '-am', 'lose the sheet');
  const fixed = initRun(store);
  assert.equal(fixed.stdout.trim(), `apply: store initialised ${store}`);
  assert.ok(existsSync(join(store, 'RULINGS.md')));
  assert.equal(git(store, 'log', '-1', '--format=%s'), 'memory: init');
});

test('--init commits with no git identity configured', () => {
  const root = testTemp('nova-init-');
  const store = join(root, 'memory');
  const home = join(root, 'home');
  mkdirSync(home);
  // A home with no .gitconfig and no system config: git has no name or address to commit with.
  const res = initRun(store, { HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(home, 'none') });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.stdout.trim(), `apply: store initialised ${store}`);
  assert.equal(git(store, 'log', '--format=%an <%ae>'), 'Nova <nova@example.com>');
});
