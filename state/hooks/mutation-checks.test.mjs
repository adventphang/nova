// mutation-checks.test.mjs: the manifest that decides which mutation checks run
// (mutation-checks.mjs), and the git-free logic around it in test-all.mjs.
// Run: node --test state/hooks/mutation-checks.test.mjs   (or: node state/hooks/test-all.mjs)
//
// A mutation check that stops running because its manifest entry went stale is the failure this
// guards: the suite it vouches for would drift to "passes against the bug" unnoticed.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MUTATION_CHECKS, ALWAYS_GUARDED, selectChecks } from './mutation-checks.mjs';
import { parseArgs, SHARDS, SERIAL, discoverSuites } from './test-all.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..', '..');

// --- the manifest matches the repo -----------------------------------------------------------

test('every *.mutation-check.mjs has exactly one manifest entry, and every entry has a script', () => {
  const onDisk = readdirSync(HERE).filter((f) => f.endsWith('.mutation-check.mjs')).sort();
  const listed = MUTATION_CHECKS.map((c) => c.script).sort();
  assert.deepEqual(listed, onDisk);
  assert.equal(new Set(listed).size, listed.length, 'a script is listed twice');
});

test('every guard exists, as a file or (with a trailing slash) a directory', () => {
  for (const c of [...MUTATION_CHECKS, { script: 'always', guards: ALWAYS_GUARDED }]) {
    assert.ok(c.guards.length > 0, `${c.script} guards nothing`);
    for (const g of c.guards) {
      const p = join(REPO, g);
      assert.ok(existsSync(p), `${c.script}: guard "${g}" does not exist`);
      assert.equal(statSync(p).isDirectory(), g.endsWith('/'), `${c.script}: guard "${g}" must end in "/" exactly when it is a directory`);
    }
  }
});

test('every .mjs file a mutation check names in code is covered by one of its guards', () => {
  const NAME = /[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.mjs/g;
  for (const c of MUTATION_CHECKS) {
    const code = readFileSync(join(HERE, c.script), 'utf8')
      .split('\n')
      .filter((l) => !/^\s*\/\//.test(l))
      .map((l) => l.replace(/\s\/\/ .*$/, ''))
      .join('\n');
    const covered = new Set(c.guards.map((g) => (g.endsWith('/') ? g : basename(g))));
    const dirs = c.guards.filter((g) => g.endsWith('/'));
    for (const name of new Set(code.match(NAME) ?? [])) {
      if (name === c.script || name === 'mutation-lib.mjs') continue;
      const inGuardedDir = dirs.some((d) => existsSync(join(REPO, d, name)));
      assert.ok(covered.has(name) || inGuardedDir, `${c.script} names ${name}, but no guard covers it (add it to mutation-checks.mjs)`);
    }
  }
});

test('every relative import of a guarded .mjs file, followed transitively, is covered by a guard of the same check', () => {
  const IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*)['"](\.{1,2}\/[^'"]+)['"]/g;
  const toRel = (abs) => abs.slice(REPO.length + 1).replaceAll('\\', '/');
  for (const c of MUTATION_CHECKS) {
    const isCovered = (rel) => c.guards.some((g) => (g.endsWith('/') ? rel.startsWith(g) : rel === g));
    const seen = new Set();
    const queue = c.guards.filter((g) => g.endsWith('.mjs'));
    for (const g of c.guards.filter((d) => d.endsWith('/'))) {
      const dir = join(REPO, g);
      for (const f of readdirSync(dir)) if (f.endsWith('.mjs')) queue.push(`${g}${f}`);
    }
    while (queue.length) {
      const rel = queue.pop();
      if (seen.has(rel)) continue;
      seen.add(rel);
      const abs = join(REPO, rel);
      if (!existsSync(abs)) continue;
      for (const m of readFileSync(abs, 'utf8').matchAll(IMPORT)) {
        const target = toRel(join(dirname(abs), m[1]));
        if (!target.endsWith('.mjs')) continue;
        if (basename(target) === 'mutation-lib.mjs' || basename(target) === c.script) continue;
        assert.ok(isCovered(target), `${c.script}: ${rel} imports ${target}, but no guard of this check covers it (add it to mutation-checks.mjs)`);
        queue.push(target);
      }
    }
  }
});

// --- selectChecks ---------------------------------------------------------------------------

const ran = (plan) => plan.filter((c) => c.run).map((c) => c.script);

test('nothing guarded changed: every check is skipped, with a reason', () => {
  const plan = selectChecks({ changed: new Set(['MANUAL.md', 'procedures/morning-briefing.md']) });
  assert.deepEqual(ran(plan), []);
  assert.ok(plan.every((c) => /no guarded file/.test(c.why)));
});

test('a guarded module runs its own check and no other', () => {
  assert.deepEqual(ran(selectChecks({ changed: new Set(['state/hooks/lock.mjs']) })), ['lock.mutation-check.mjs']);
});

test('a guarded directory counts by prefix; a look-alike sibling does not', () => {
  assert.deepEqual(ran(selectChecks({ changed: new Set(['state/hooks/fixtures/memory/garden/case.json']) })), ['garden.mutation-check.mjs']);
  assert.deepEqual(ran(selectChecks({ changed: new Set(['state/hooks/fixtures/memory/garden-old/x.json', 'state/hooks/fixtures/memory/gardenx']) })), []);
});

test('a shared module wakes every check that guards it', () => {
  const woken = ran(selectChecks({ changed: new Set(['state/hooks/apply.mjs']) })).sort();
  for (const s of ['garden.mutation-check.mjs', 'memory-containment.mutation-check.mjs', 'memory-gates.mutation-check.mjs', 'retain.mutation-check.mjs', 'scrub.mutation-check.mjs']) {
    assert.ok(woken.includes(s), `${s} guards apply.mjs`);
  }
  assert.ok(!woken.includes('lock.mutation-check.mjs'));
});

test('the manifest lists exactly the shipped checks', () => {
  assert.deepEqual(MUTATION_CHECKS.map((c) => c.script).sort(), [
    'garden.mutation-check.mjs', 'lock.mutation-check.mjs', 'memory-containment.mutation-check.mjs',
    'memory-gates.mutation-check.mjs', 'memory-health.mutation-check.mjs', 'retain.mutation-check.mjs',
    'scrub.mutation-check.mjs',
  ]);
});

test('a changed check script, the manifest, the lib or test-all runs the affected check, or all of them', () => {
  assert.deepEqual(ran(selectChecks({ changed: new Set(['state/hooks/lock.mutation-check.mjs']) })), ['lock.mutation-check.mjs']);
  for (const f of ALWAYS_GUARDED) {
    assert.equal(ran(selectChecks({ changed: new Set([f]) })).length, MUTATION_CHECKS.length, f);
  }
});

test('--full runs everything; git trouble (changed = null) runs everything', () => {
  assert.equal(ran(selectChecks({ changed: new Set(), full: true })).length, MUTATION_CHECKS.length);
  const failSafe = selectChecks({ changed: null });
  assert.equal(ran(failSafe).length, MUTATION_CHECKS.length);
  assert.ok(failSafe.every((c) => /git could not/.test(c.why)));
});

// --- test-all ---------------------------------------------------------------------------------

test('parseArgs reads the flags and refuses anything else', () => {
  assert.deepEqual({ ...parseArgs(['--full', '--verbose', '--jobs=3']) }, { full: true, verbose: true, jobs: 3, since: null });
  assert.equal(parseArgs([]).full, false);
  assert.match(parseArgs(['--ful']).error, /unknown argument/);
  assert.match(parseArgs(['--jobs=0']).error, /unknown argument/);
});

test('every sharded suite exists, and honours NOVA_TEST_SHARD', () => {
  const names = discoverSuites().map((s) => s.name);
  for (const name of Object.keys(SHARDS)) {
    assert.ok(names.includes(name), `${name} is sharded but is not a suite`);
    assert.match(readFileSync(join(HERE, name), 'utf8'), /NOVA_TEST_SHARD/, `${name} is sharded but ignores NOVA_TEST_SHARD`);
  }
});

test('every serial suite exists, and no serial suite is sharded', () => {
  const names = discoverSuites().map((s) => s.name);
  for (const name of SERIAL) {
    assert.ok(names.includes(name), `${name} is serial but is not a suite`);
    assert.ok(!(name in SHARDS), `${name} is both serial and sharded`);
  }
});
