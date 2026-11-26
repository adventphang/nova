// nest-check.test.mjs: fixtures are synthetic meta files only (no transcript content).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { nestCheck, parseArgs, run } from './nest-check.mjs';
import { transcriptDirFor, mainRepoDir } from './nova-config.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FIX = join(HERE, 'fixtures', 'nest-check');
const dir = (n) => join(FIX, n);
const has = (r, frag) => r.problems.some((p) => p.includes(frag));

test('ok: depth-2 children of an orchestrator pass', () => {
  const r = nestCheck({ sessionDir: dir('ok'), parent: 'p1', expect: 2, types: ['nova-worker', 'nova-reviewer'] });
  assert.equal(r.ok, true, r.problems.join('|'));
  assert.deepEqual(r.children.map((c) => c.agentId), ['c1', 'c2']);
  assert.equal(r.children[0].description, 'Synthetic child 1');
});

test('ok: parent found through its toolUseId', () => {
  const r = nestCheck({ sessionDir: dir('ok'), toolUseId: 'toolu_SYNTH01', expect: 2 });
  assert.equal(r.ok, true, r.problems.join('|'));
  assert.equal(r.parent, 'p1');
});

test('tool-use-id matching nothing fails closed', () => {
  const r = nestCheck({ sessionDir: dir('ok'), toolUseId: 'toolu_NOPE' });
  assert.equal(r.ok, false);
  assert.ok(has(r, 'tool-use-id'));
});

test('main: depth-1 children without parentAgentId pass', () => {
  const r = nestCheck({ sessionDir: dir('main-ok'), parent: 'main', expect: 2 });
  assert.equal(r.ok, true, r.problems.join('|'));
  assert.equal(r.children.length, 2);
});

test('main: nested children are not main children', () => {
  const r = nestCheck({ sessionDir: dir('ok'), parent: 'main', expect: 1 });
  assert.equal(r.ok, true, r.problems.join('|'));
  assert.deepEqual(r.children.map((c) => c.agentId), ['p1']);
  assert.deepEqual(r.descendants.map((c) => c.agentId), ['c1', 'c2']);
});

test('--expect above the passing count fails', () => {
  const r = nestCheck({ sessionDir: dir('ok'), parent: 'p1', expect: 3 });
  assert.equal(r.ok, false);
  assert.ok(has(r, 'expected at least 3'));
});

test('zero children with --expect 1 fails', () => {
  const r = nestCheck({ sessionDir: dir('ok'), parent: 'c1', expect: 1 });
  assert.equal(r.ok, false);
});

test('missing finished is a problem, never a pass', () => {
  const r = nestCheck({ sessionDir: dir('missing-finished'), parent: 'p1', expect: 1 });
  assert.equal(r.ok, false);
  assert.ok(has(r, 'finished missing'));
});

test('finished:false is a problem', () => {
  const r = nestCheck({ sessionDir: dir('unfinished'), parent: 'p1' });
  assert.equal(r.ok, false);
  assert.ok(has(r, 'not finished'));
});

test('malformed JSON is a problem', () => {
  const r = nestCheck({ sessionDir: dir('malformed'), parent: 'p1', expect: 1 });
  assert.equal(r.ok, false);
  assert.ok(has(r, 'malformed JSON'));
});

test('missing spawnDepth on a child is a problem', () => {
  const r = nestCheck({ sessionDir: dir('no-depth'), parent: 'p1', expect: 1 });
  assert.equal(r.ok, false);
  assert.ok(has(r, 'spawnDepth missing'));
});

test('wrong spawnDepth is a problem', () => {
  const r = nestCheck({ sessionDir: dir('wrong-depth'), parent: 'p1' });
  assert.equal(r.ok, false);
  assert.ok(has(r, 'expected 2'));
});

test('agentType outside the allowed set is a problem', () => {
  const r = nestCheck({ sessionDir: dir('wrong-type'), parent: 'p1', types: ['nova-worker'] });
  assert.equal(r.ok, false);
  assert.ok(has(r, 'not allowed'));
});

test('missing parent meta is a problem', () => {
  const r = nestCheck({ sessionDir: dir('missing-parent'), parent: 'pGONE', expect: 1 });
  assert.equal(r.ok, false);
  assert.ok(has(r, 'no parseable meta'));
});

test('a cycle is caught, not looped', () => {
  const r = nestCheck({ sessionDir: dir('cycle'), parent: 'a' });
  assert.equal(r.ok, false);
  assert.ok(has(r, 'cycle'));
});

test('--list-tree skips the checks but keeps structural problems', () => {
  const tree = nestCheck({ sessionDir: dir('unfinished'), parent: 'p1', listTree: true });
  assert.equal(tree.ok, true);
  assert.equal(tree.children.length, 1);
  const bad = nestCheck({ sessionDir: dir('malformed'), parent: 'p1', listTree: true });
  assert.equal(bad.ok, false);
});

test('nonexistent session folder exits 2', () => {
  const r = run(['--parent', 'main', '--session-dir', join(FIX, 'no-such-dir')]);
  assert.equal(r.code, 2);
  assert.equal(JSON.parse(r.out).ok, false);
});

test('usage errors', () => {
  for (const argv of [[], ['--parent'], ['--parent', 'p1', '--tool-use-id', 'toolu_X'], ['--parent', 'p1', '--expect', 'x'], ['--parent', '../x'], ['--bogus']]) {
    assert.throws(() => parseArgs(argv, { CLAUDE_CODE_SESSION_ID: 'abc-123' }), `argv ${argv}`);
  }
  assert.throws(() => parseArgs(['--parent', 'main'], {}));
  assert.throws(() => parseArgs(['--parent', 'main'], { CLAUDE_CODE_SESSION_ID: '../evil' }));
});

test('default session dir comes from CLAUDE_CODE_SESSION_ID', () => {
  const o = parseArgs(['--parent', 'main', '--type', 'a', '--type', 'b'], { CLAUDE_CODE_SESSION_ID: 'abc-123' });
  assert.equal(o.sessionDir, `${transcriptDirFor(mainRepoDir()).replace(/\\/g, '/')}/abc-123`);
  assert.deepEqual(o.types, ['a', 'b']);
});

test('CLI prints one JSON line and exits 0 / 1 / 2', () => {
  const cli = join(HERE, 'nest-check.mjs');
  const go = (...a) => spawnSync(process.execPath, [cli, ...a], { encoding: 'utf8' });
  const ok = go('--parent', 'p1', '--session-dir', dir('ok'), '--expect', '2');
  assert.equal(ok.status, 0);
  assert.equal(ok.stdout.trim().split('\n').length, 1);
  assert.equal(go('--parent', 'p1', '--session-dir', dir('unfinished')).status, 1);
  assert.equal(go('--session-dir', dir('ok')).status, 2);
});
