// backup.test.mjs — ops/backup.mjs, the nightly backup, run against a throwaway world.
//
// Each case builds a copy of Nova's repo (ops/backup.mjs and the state/hooks modules, its own git
// repo), a throwaway home folder holding the copy's memory store, and a local bare remote for each.
// The backup runs from the copy with HOME and USERPROFILE pointed at that home, so it finds the
// copy's store exactly as a real install would. gh is a stub on PATH; without it, PATH holds only a
// folder with git. No real remote and no real gh is ever reached.
// Run: node --test state/hooks/backup.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  mkdirSync, copyFileSync, readdirSync, writeFileSync, readFileSync, existsSync, chmodSync, symlinkSync,
} from 'node:fs';
import { join, dirname, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { testTemp } from './test-temp.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, '..', '..');
const WIN = process.platform === 'win32';

function git(dir, ...args) {
  const r = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function commit(dir, file, text) {
  writeFileSync(join(dir, file), text);
  git(dir, 'add', '--', file);
  git(dir, 'commit', '-q', '-m', `add ${file}`);
  return git(dir, 'rev-parse', 'HEAD');
}

const fwd = (p) => p.replace(/\\/g, '/');

// The folder that holds the real git, for a PATH without gh.
function gitOnlyBin(root) {
  const found = spawnSync(WIN ? 'where' : 'which', ['git'], { encoding: 'utf8' }).stdout.split(/\r?\n/).filter(Boolean);
  // On Windows, Git's cmd folder: its git.exe sets up the rest of Git's tools itself.
  const where = (WIN && found.find((p) => /[\\/]cmd[\\/]git\.exe$/i.test(p))) || found[0];
  if (WIN) {
    const dir = dirname(where);
    assert.ok(!readdirSync(dir).some((f) => /^gh(\.|$)/i.test(f)), `git's folder ${dir} holds gh`);
    return dir;
  }
  const bin = join(root, 'gitbin');
  if (!existsSync(join(bin, 'git'))) {
    mkdirSync(bin, { recursive: true });
    symlinkSync(where, join(bin, 'git'));
  }
  return bin;
}

function world() {
  const root = testTemp('nova-backup-');
  const repo = join(root, 'repo');
  mkdirSync(join(repo, 'state', 'hooks'), { recursive: true });
  mkdirSync(join(repo, 'ops'), { recursive: true });
  for (const f of readdirSync(HERE)) {
    if (f.endsWith('.mjs') && !/\.(test|mutation-check)\.mjs$/.test(f)) copyFileSync(join(HERE, f), join(repo, 'state', 'hooks', f));
  }
  copyFileSync(join(REPO, 'ops', 'backup.mjs'), join(repo, 'ops', 'backup.mjs'));
  writeFileSync(join(repo, '.gitignore'), 'state/*\n!state/hooks/\n');
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'seed');

  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const baseEnv = { ...process.env };
  for (const k of Object.keys(baseEnv)) if (k.startsWith('NOVA_') || k.startsWith('STUB_GH')) delete baseEnv[k];
  Object.assign(baseEnv, { HOME: home, USERPROFILE: home, GIT_CONFIG_NOSYSTEM: '1' });
  const store = spawnSync(process.execPath, [join(repo, 'state', 'hooks', 'nova-config.mjs'), 'store'], { encoding: 'utf8', env: baseEnv }).stdout.trim();
  mkdirSync(store, { recursive: true });
  writeFileSync(join(store, 'MEMORY.md'), '# Memory Index\n');
  git(store, 'init', '-q', '-b', 'main');
  git(store, 'add', '-A');
  git(store, 'commit', '-q', '-m', 'memory: init');

  // The gh stub: answers `repo view <url> --json visibility` from STUB_GH_VISIBILITY, fails on
  // STUB_GH_FAIL, and logs each call.
  const ghBin = join(root, 'ghbin');
  mkdirSync(ghBin, { recursive: true });
  const ghLog = join(root, 'gh-calls.log');
  writeFileSync(join(ghBin, 'gh-stub.mjs'), [
    "import { appendFileSync } from 'node:fs';",
    `appendFileSync(${JSON.stringify(ghLog)}, JSON.stringify(process.argv.slice(2)) + '\\n');`,
    "if (process.env.STUB_GH_FAIL) { process.stderr.write('stub: not found\\n'); process.exit(1); }",
    "process.stdout.write(JSON.stringify({ visibility: process.env.STUB_GH_VISIBILITY || 'PRIVATE' }) + '\\n');",
  ].join('\n'));
  if (WIN) writeFileSync(join(ghBin, 'gh.cmd'), `@"${process.execPath}" "%~dp0gh-stub.mjs" %*\r\n`);
  else {
    writeFileSync(join(ghBin, 'gh'), `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/gh-stub.mjs" "$@"\n`);
    chmodSync(join(ghBin, 'gh'), 0o755);
  }

  const w = {
    root, repo, store, home, ghLog,
    remote: (name, dir) => {
      const bare = join(root, `${name}.git`);
      spawnSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
      git(dir, 'remote', 'add', 'origin', fwd(bare));
      return bare;
    },
    // Runs the copy's backup. gh: 'stub' puts the stub first on PATH; 'none' leaves PATH with git only.
    run: ({ gh = 'stub', env = {}, args = [] } = {}) => {
      const e = { ...baseEnv, ...env };
      const pathKey = Object.keys(e).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
      const path = gh === 'stub' ? `${ghBin}${delimiter}${e[pathKey]}` : gitOnlyBin(root);
      for (const k of Object.keys(e)) if (k.toUpperCase() === 'PATH') delete e[k];
      e.PATH = path;
      const r = spawnSync(process.execPath, [join(repo, 'ops', 'backup.mjs'), ...args], { encoding: 'utf8', env: e, cwd: repo });
      const lines = r.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l));
      return { status: r.status, stderr: r.stderr, by: Object.fromEntries(lines.map((l) => [l.repo, l])), lines };
    },
    digest: () => (existsSync(join(repo, 'state', 'pending-digest.md')) ? readFileSync(join(repo, 'state', 'pending-digest.md'), 'utf8') : ''),
    head: (bare, ref = 'main') => {
      const r = spawnSync('git', ['-C', bare, 'rev-parse', '--verify', '-q', ref], { encoding: 'utf8' });
      return r.status === 0 ? r.stdout.trim() : null;
    },
    config: (obj) => {
      mkdirSync(join(repo, 'config'), { recursive: true });
      writeFileSync(join(repo, 'config', 'nova.json'), JSON.stringify(obj));
    },
    stubLock: (code) => writeFileSync(join(repo, 'state', 'hooks', 'lock.mjs'), `process.exit(${code});\n`),
  };
  return w;
}

test('no remote: nothing to do for either repo, and nothing in the digest', () => {
  const w = world();
  const r = w.run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.lines.length, 2);
  assert.equal(r.by.nova.outcome, 'nothing');
  assert.equal(r.by.memory.outcome, 'nothing');
  assert.equal(w.digest(), '');
});

test('a private remote (gh PRIVATE): both repos pushed, a digest line each; a second run does nothing', () => {
  const w = world();
  const nova = w.remote('nova', w.repo);
  const mem = w.remote('memory', w.store);
  const r = w.run({ env: { STUB_GH_VISIBILITY: 'PRIVATE' } });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.by.nova.outcome, 'pushed');
  assert.equal(r.by.memory.outcome, 'pushed');
  assert.equal(w.head(nova), git(w.repo, 'rev-parse', 'main'));
  assert.equal(w.head(mem), git(w.store, 'rev-parse', 'main'));
  const calls = readFileSync(w.ghLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  assert.deepEqual(calls[0], ['repo', 'view', fwd(nova), '--json', 'visibility']);
  assert.equal(w.digest().split('\n').filter(Boolean).length, 2);
  assert.match(w.digest(), /Backup \| nova pushed/);

  commit(w.repo, 'more.txt', 'x');
  const again = w.run();
  assert.equal(again.by.nova.outcome, 'pushed');
  assert.equal(again.by.memory.outcome, 'nothing', 'the store is not ahead');
  assert.equal(w.digest().split('\n').filter(Boolean).length, 3);
});

test('gh says PUBLIC, or fails: refused, nothing pushed, a warning line in the digest, exit 1', () => {
  for (const env of [{ STUB_GH_VISIBILITY: 'PUBLIC' }, { STUB_GH_VISIBILITY: 'INTERNAL' }, { STUB_GH_FAIL: '1' }]) {
    const w = world();
    const nova = w.remote('nova', w.repo);
    w.config({ backupConfirmed: { nova: true, memory: true } });
    const r = w.run({ env });
    assert.equal(r.status, 1);
    assert.equal(r.by.nova.outcome, 'refused', JSON.stringify(env));
    assert.equal(w.head(nova), null, 'nothing reached the remote');
    assert.match(w.digest(), /⚠️ Backup \| nova refused/);
  }
});

test('without gh: each repo pushes only when config/nova.json confirms that repo (backupConfirmed.nova, .memory)', () => {
  const w = world();
  const nova = w.remote('nova', w.repo);
  const mem = w.remote('memory', w.store);
  for (const confirmed of ['yes', true, { nova: 'yes' }]) {
    w.config({ backupConfirmed: confirmed });
    const r = w.run({ gh: 'none' });
    assert.equal(r.by.nova.outcome, 'refused', JSON.stringify(confirmed));
    assert.match(r.by.nova.why, /backupConfirmed\.nova/);
    assert.equal(r.by.memory.outcome, 'refused', JSON.stringify(confirmed));
    assert.match(r.by.memory.why, /backupConfirmed\.memory/);
  }
  assert.equal(w.head(nova), null);
  // One confirmation covers its own repo only.
  w.config({ backupConfirmed: { nova: true, memory: false } });
  const one = w.run({ gh: 'none' });
  assert.equal(one.status, 1, 'the store is still refused');
  assert.equal(one.by.nova.outcome, 'pushed');
  assert.equal(one.by.memory.outcome, 'refused');
  assert.equal(w.head(nova), git(w.repo, 'rev-parse', 'main'));
  assert.equal(w.head(mem), null, 'the unconfirmed store reached nothing');
  w.config({ backupConfirmed: { nova: true, memory: true } });
  const both = w.run({ gh: 'none' });
  assert.equal(both.status, 0, both.stderr);
  assert.equal(both.by.memory.outcome, 'pushed');
  assert.equal(w.head(mem), git(w.store, 'rev-parse', 'main'));
  assert.ok(!existsSync(w.ghLog), 'no gh was run');
});

test('the consolidate lock held: the store is skipped tonight, with no digest line; the repo still pushes', () => {
  const w = world();
  w.remote('nova', w.repo);
  const mem = w.remote('memory', w.store);
  const acq = spawnSync(process.execPath, [join(w.repo, 'state', 'hooks', 'lock.mjs'), 'acquire', '--lock', 'consolidate', '--owner', 'test', '--command', 'test'], { encoding: 'utf8', cwd: w.repo });
  assert.equal(acq.status, 0, acq.stderr);
  const r = w.run();
  assert.equal(r.by.nova.outcome, 'pushed');
  assert.equal(r.by.memory.outcome, 'skipped');
  assert.equal(r.by.memory.warning, undefined);
  assert.equal(w.head(mem), null);
  assert.doesNotMatch(w.digest(), /memory/);
});

test('a lock fault (exit 20): the store is skipped with a warning line', () => {
  const w = world();
  const mem = w.remote('memory', w.store);
  w.stubLock(20);
  const r = w.run();
  assert.equal(r.by.memory.outcome, 'skipped');
  assert.equal(r.by.memory.warning, true);
  assert.equal(w.head(mem), null);
  assert.match(w.digest(), /⚠️ Backup \| memory skipped/);
});

test('never a force: an origin/main that main lacks is refused and left as it was', () => {
  const w = world();
  const nova = w.remote('nova', w.repo);
  w.run();
  const other = join(w.root, 'other');
  spawnSync('git', ['clone', '-q', nova, other]);
  const theirs = commit(other, 'theirs.txt', 'theirs');
  git(other, 'push', '-q', 'origin', 'main');
  commit(w.repo, 'ours.txt', 'ours');
  const r = w.run();
  assert.equal(r.by.nova.outcome, 'refused');
  assert.equal(w.head(nova), theirs);
});

test('only main is pushed: no other branch, no tag', () => {
  const w = world();
  const nova = w.remote('nova', w.repo);
  git(w.repo, 'checkout', '-q', '-b', 'side');
  commit(w.repo, 'side.txt', 'side');
  git(w.repo, 'tag', '-a', 'v1', '-m', 'v1');
  git(w.repo, 'checkout', '-q', 'main');
  git(w.repo, 'tag', '-a', 'v0', '-m', 'v0');
  const r = w.run();
  assert.equal(r.by.nova.outcome, 'pushed');
  assert.equal(w.head(nova, 'refs/heads/side'), null);
  assert.equal(w.head(nova, 'refs/tags/v0'), null);
  assert.equal(w.head(nova, 'refs/tags/v1'), null);
});

test('a mirror remote is refused', () => {
  const w = world();
  const nova = w.remote('nova', w.repo);
  git(w.repo, 'config', 'remote.origin.mirror', 'true');
  const r = w.run();
  assert.equal(r.by.nova.outcome, 'refused');
  assert.equal(w.head(nova), null);
});

test('--dry-run checks and pushes nothing, writes no digest line', () => {
  const w = world();
  const nova = w.remote('nova', w.repo);
  const r = w.run({ args: ['--dry-run'] });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.by.nova.why, /would push/);
  assert.equal(w.head(nova), null);
  assert.equal(w.digest(), '');
});

test('the backup runs without a prompt: settings allow it, and the nightly job calls it', () => {
  const settings = JSON.parse(readFileSync(join(REPO, '.claude', 'settings.json'), 'utf8'));
  for (const rule of ['Bash(node ops/backup.mjs)', 'Bash(node ops/backup.mjs:*)']) assert.ok(settings.permissions.allow.includes(rule), rule);
  const job = JSON.parse(readFileSync(join(REPO, 'crons.json'), 'utf8')).jobs.find((j) => j.name === 'nightly-backup');
  assert.match(job.prompt, /`node ops\/backup\.mjs`/);
});
