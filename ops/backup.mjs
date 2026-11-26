#!/usr/bin/env node
// backup.mjs: the nightly backup. Pushes Nova's repo and her memory store to their own remote
// named `origin`, each on its own, plainly and only to a private remote.
//
// For each of the repo (the main checkout) and the memory store (`node state/hooks/nova-config.mjs
// store`), in that order:
//   1. No remote `origin`, no branch `main`, or nothing on main ahead of origin/main (after
//      `git fetch origin main`): nothing to do.
//   2. A remote set to mirror, or an origin/main that main does not contain: refused (a plain push
//      would not be a plain fast-forward of main).
//   3. The private check, on origin's push URL. With `gh` on PATH, `gh repo view <url> --json
//      visibility` must say PRIVATE; anything else (PUBLIC, INTERNAL, an error) is refused. Without
//      `gh`, `config/nova.json` must confirm that repo by name, `"backupConfirmed": { "nova": true,
//      "memory": true }` (each set when the owner confirmed that repo's remote is private); a repo
//      not confirmed is refused.
//   4. The store only: `node state/hooks/lock.mjs status --lock consolidate`. Exit 10 (the nightly
//      memory job holds it) skips the store tonight; exit 20 skips it with a warning.
//   5. `git push origin main:main`: never a force, never another branch, never a tag.
//
// Output: one JSON line per repo on stdout,
//   {"repo":"nova"|"memory","outcome":"pushed"|"nothing"|"skipped"|"refused"|"failed", ...detail}.
// A push, a refusal, a failure or a lock-fault skip appends one line to state/pending-digest.md
// (memory-io.mjs appendDigest); a refusal, failure or warning is a ⚠️ line naming the repo and why.
// Nothing else is written. --dry-run runs every check and pushes nothing, writes no digest line.
//
// Exit: 0 when nothing was refused or failed, 1 otherwise.
//
// Node built-ins only. British English in prose and comments; American English in identifiers.

import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { mainRepoDir, memoryStoreFor } from '../state/hooks/nova-config.mjs';
import { appendDigest } from '../state/hooks/memory-io.mjs';

const IS_ENTRYPOINT =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

// English messages (the first push matches one), and never a credential prompt at night.
const GIT_ENV = { ...process.env, LC_ALL: 'C', LANGUAGE: 'C', GIT_TERMINAL_PROMPT: '0' };

function git(dir, args) {
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: GIT_ENV, windowsHide: true, timeout: 120000 });
  return { ok: !r.error && r.status === 0, out: (r.stdout || '').trim(), err: (r.stderr || String(r.error || '')).trim() };
}

const oneLine = (s) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, 200);

// gh as the shell would find it on PATH (PATHEXT on Windows), or null.
export function findOnPath(name, env = process.env) {
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH');
  const dirs = String((key && env[key]) || '').split(delimiter).filter(Boolean);
  const exts = process.platform === 'win32'
    ? String(env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : [''];
  for (const d of dirs) {
    for (const e of exts) {
      const p = join(d.replace(/^"(.*)"$/, '$1'), name + e.toLowerCase());
      try { if (statSync(p).isFile()) return p; } catch { /* not here */ }
    }
  }
  return null;
}

// A remote URL safe to hand to gh, even through cmd.exe for a .cmd shim.
const SAFE_URL = /^[A-Za-z0-9@:/\\._~+-]+$/;

function ghVisibility(gh, url) {
  if (!SAFE_URL.test(url)) return { ok: false, why: 'the remote URL has characters the private check will not pass to gh' };
  const args = ['repo', 'view', url, '--json', 'visibility'];
  const shim = process.platform === 'win32' && /\.(cmd|bat)$/i.test(gh);
  const r = shim
    ? spawnSync(`"${gh}" ${args.map((a) => `"${a}"`).join(' ')}`, { encoding: 'utf8', shell: true, windowsHide: true, timeout: 60000 })
    : spawnSync(gh, args, { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  if (r.error || r.status !== 0) return { ok: false, why: `gh repo view failed: ${oneLine(r.stderr || r.error)}` };
  let v = null;
  try { v = JSON.parse(r.stdout).visibility; } catch { /* unreadable */ }
  return v === 'PRIVATE' ? { ok: true } : { ok: false, why: `gh says the remote is ${v || 'of unknown visibility'}, not PRIVATE` };
}

// The owner's confirmation that this repo's remote is private: one per repo, never one for both.
function backupConfirmed(repoDir, name) {
  try {
    const c = JSON.parse(readFileSync(join(repoDir, 'config', 'nova.json'), 'utf8')).backupConfirmed;
    return !!c && typeof c === 'object' && c[name] === true;
  } catch { return false; }
}

function consolidateLock(repoDir) {
  const r = spawnSync(process.execPath, [join(repoDir, 'state', 'hooks', 'lock.mjs'), 'status', '--lock', 'consolidate'], {
    cwd: repoDir, encoding: 'utf8', windowsHide: true, timeout: 60000,
  });
  return r.error ? 20 : r.status;
}

// One repo's backup: the checks above, then the push. Returns the JSON line's object.
export function backupOne(name, dir, { repoDir, dryRun = false, env = process.env } = {}) {
  const res = (outcome, detail = {}) => ({ repo: name, outcome, ...detail });
  if (!existsSync(join(dir, '.git'))) return res('nothing', { why: 'not a git repo' });
  const url = git(dir, ['remote', 'get-url', '--push', 'origin']);
  if (!url.ok || !url.out) return res('nothing', { why: 'no remote named origin' });
  if (!git(dir, ['rev-parse', '--verify', '-q', 'refs/heads/main']).ok) return res('nothing', { why: 'no branch main' });
  if (git(dir, ['config', '--get', 'remote.origin.mirror']).out === 'true') return res('refused', { why: 'origin is set to mirror' });
  const fetch = git(dir, ['fetch', '-q', 'origin', 'main']);
  const remoteMain = git(dir, ['rev-parse', '--verify', '-q', 'refs/remotes/origin/main']);
  if (!fetch.ok && remoteMain.ok) return res('failed', { why: `git fetch failed: ${oneLine(fetch.err)}` });
  if (remoteMain.ok) {
    if (!git(dir, ['merge-base', '--is-ancestor', 'refs/remotes/origin/main', 'refs/heads/main']).ok) {
      return res('refused', { why: 'origin/main has commits main does not; a plain push cannot land' });
    }
    const ahead = git(dir, ['rev-list', '--count', 'refs/remotes/origin/main..refs/heads/main']);
    if (ahead.ok && ahead.out === '0') return res('nothing', { why: 'main is not ahead of origin/main' });
  } else if (!fetch.ok && !/couldn't find remote ref|could not find remote ref/i.test(fetch.err)) {
    return res('failed', { why: `git fetch failed: ${oneLine(fetch.err)}` });
  }
  const gh = findOnPath('gh', env);
  if (gh) {
    const v = ghVisibility(gh, url.out);
    if (!v.ok) return res('refused', { why: v.why });
  } else if (!backupConfirmed(repoDir, name)) {
    return res('refused', { why: `gh is not installed and config/nova.json has no backupConfirmed.${name}: true` });
  }
  if (name === 'memory') {
    const lock = consolidateLock(repoDir);
    if (lock === 10) return res('skipped', { why: 'the consolidate lock is held' });
    if (lock !== 0) return res('skipped', { why: `lock status fault (exit ${lock})`, warning: true });
  }
  if (dryRun) return res('nothing', { why: 'dry run: would push' });
  const push = git(dir, ['push', '-q', '--no-follow-tags', 'origin', 'refs/heads/main:refs/heads/main']);
  return push.ok ? res('pushed') : res('failed', { why: `git push failed: ${oneLine(push.err)}` });
}

export function digestLine(r) {
  if (r.outcome === 'pushed') return `Backup | ${r.repo} pushed to origin`;
  if (r.outcome === 'refused' || r.outcome === 'failed' || r.warning) return `⚠️ Backup | ${r.repo} ${r.outcome}: ${r.why}`;
  return null;
}

function main(argv) {
  const dryRun = argv.includes('--dry-run');
  const unknown = argv.filter((a) => a !== '--dry-run');
  if (unknown.length) {
    process.stderr.write('usage: node ops/backup.mjs [--dry-run]\n');
    return 2;
  }
  const repoDir = mainRepoDir();
  const stateDir = join(repoDir, 'state');
  let bad = false;
  for (const [name, dir] of [['nova', repoDir], ['memory', memoryStoreFor(repoDir)]]) {
    let r;
    try { r = backupOne(name, dir, { repoDir, dryRun }); } catch (e) { r = { repo: name, outcome: 'failed', why: oneLine(e && e.message) }; }
    process.stdout.write(JSON.stringify(r) + '\n');
    if (r.outcome === 'refused' || r.outcome === 'failed') bad = true;
    const line = dryRun ? null : digestLine(r);
    if (line) appendDigest(stateDir, line);
  }
  return bad ? 1 : 0;
}

if (IS_ENTRYPOINT) process.exitCode = main(process.argv.slice(2));

