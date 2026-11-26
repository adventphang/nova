// memory-git.mjs — the Memory modules' git helpers (formats §3.5, §12.3).
//
// One wrapper for every git call the mechanism makes, the commit-age checks the nightly retire
// path and the gardener share, and the applier's explicit-path commit. No command here takes a
// value that could reach git as an option: a commit is held to hex digits first.
//
// Exports:
//   git(dir, args, opts)             -> { ok, status, stdout, stderr }; status is null when git could
//                                       not run. `opts.timeout`, `opts.deadline`
//                                       (epoch ms, shared by a run of calls), `opts.maxBuffer`.
//   commitOnMain(repoDir, commit, { dated })
//                                    -> { ok: true, date, iso } (the committer date, YYYY-MM-DD, and
//                                       the full instant) when `commit` is an ancestor of `main`, or
//                                       { ok: false, reason }. `dated: false` skips the date.
//   commitPostdatesNote(chk, updated)-> is that commit strictly later than the note's last update?
//   commitStore(store, notePaths, msg, log)
//                                    -> commits MEMORY.md, RULINGS.md (once it exists) and the
//                                       named note paths only; never `git add -A`, never
//                                       episodic/, never a push
//   identityArgs(dir)                -> [] when git has a committer identity for `dir`, else the
//                                       `-c user.name=… -c user.email=…` that gives the store's
//                                       commits one, so a machine with no git identity still saves
//
// Node built-ins only. British English in prose and comments; American English in identifiers.

import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export function git(dir, args, { timeout, deadline, maxBuffer = 64 * 1024 * 1024 } = {}) {
  // `deadline` (an epoch ms) caps a run of calls as a whole: each call gets what is left of it,
  // and once it has passed no call starts.
  if (deadline !== undefined) {
    const left = deadline - Date.now();
    if (left <= 0) return { ok: false, status: null, stdout: '', stderr: 'deadline passed' };
    timeout = timeout === undefined ? left : Math.min(timeout, left);
  }
  const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8', timeout, maxBuffer });
  if (r.error || r.status === null) return { ok: false, status: null, stdout: '', stderr: r.error ? r.error.message : '' };
  return { ok: r.status === 0, status: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
}

const COMMIT_RE = /^[0-9a-f]{7,40}$/i;

// The store is Nova's own repo: a commit there needs a name and an address, and a fresh machine
// may have set neither. Git's own configuration wins when it has both.
const FALLBACK_IDENTITY = Object.freeze(['-c', 'user.name=Nova', '-c', 'user.email=nova@example.com']);
export function identityArgs(dir) {
  const has = (key) => {
    const r = git(dir, ['config', '--get', key]);
    return r.ok && r.stdout.trim() !== '';
  };
  return has('user.name') && has('user.email') ? [] : [...FALLBACK_IDENTITY];
}

// Is `commit` an ancestor of main in `repoDir`? The commit is held to hex digits, so nothing a
// delta carries can reach git as an option.
export function commitOnMain(repoDir, commit, { dated = true } = {}) {
  const c = String(commit || '').trim();
  if (!COMMIT_RE.test(c)) return { ok: false, reason: 'superseded_by_commit is not a commit id' };
  const anc = git(repoDir, ['merge-base', '--is-ancestor', c, 'main']);
  if (anc.status === null) return { ok: false, reason: 'could not run git to check superseded_by_commit' };
  if (anc.status !== 0) return { ok: false, reason: `superseded_by_commit ${c} is not an ancestor of main` };
  if (!dated) return { ok: true, date: null, iso: null };
  const iso = git(repoDir, ['show', '-s', '--format=%cI', c]).stdout.trim();
  return /^\d{4}-\d{2}-\d{2}T/.test(iso)
    ? { ok: true, date: iso.slice(0, 10), iso }
    : { ok: true, date: null, iso: null };
}

// Is the commit strictly later than the note's last update? When `updated` carries a time,
// compare instants. A bare date has no time to compare, so the commit must fall on a later day: a
// note saved on the day of the fix may have been saved after it. A commit without a readable date
// never passes against a note that has one.
export function commitPostdatesNote(chk, updated) {
  const u = String(updated || '').trim();
  if (!u) return true;
  if (u.includes('T')) {
    const note = Date.parse(u);
    const commit = chk.iso ? Date.parse(chk.iso) : NaN;
    if (Number.isNaN(note) || Number.isNaN(commit)) return false;
    return commit > note;
  }
  if (!chk.date) return false;
  return chk.date > u.slice(0, 10);
}

// Commits only the two generated files and the named note paths. Subjects are formats §3.5.
// RULINGS.md (§8.1) is staged once it exists: a store has none until its first
// rebuild, and git refuses to add a path that is neither on disk nor tracked.
export function commitStore(store, notePaths, msg, log = console.log) {
  const generated = ['MEMORY.md', ...(existsSync(join(store, 'RULINGS.md')) ? ['RULINGS.md'] : [])];
  const add = git(store, ['add', '--', ...generated, ...notePaths]);
  if (!add.ok) {
    log(`apply: git add failed (non-fatal): ${add.stderr || 'status ' + add.status}`);
    return;
  }
  const commit = git(store, [...identityArgs(store), 'commit', '-m', msg]);
  // A no-op commit (tree unchanged) is fine; only a real failure is reported.
  if (!commit.ok && !/nothing to commit/i.test(commit.stdout)) {
    log(`apply: git commit note: ${commit.stderr || commit.stdout || 'status ' + commit.status}`);
  }
}
