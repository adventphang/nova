// memory-env.mjs — where every Memory module looks, and the one live-store guard (formats §1.2,
// §5.5).
//
// Each module resolves its paths and its clock here, so all of them agree on the defaults and on
// what a test may override. The live store is detected here and nowhere else: a store is the live
// store when it is the same folder as the memory store of this repo or of its main checkout
// (nova-config.mjs), by the file system's own identity (volume and file index, or device and
// inode, so an alias spelling is caught too), or by its real path (symlinks, junctions and `..`
// resolved, case-folded on Windows) when the live folder can't be stat'ed (in tests it may not
// exist). Where either folder is missing, the deepest folder above it that exists is compared that
// way instead, with the rest of each path compared as text (case-folded on Windows), so a link to
// a folder above a missing live store is still caught. Against the live store no test override
// steers anything, the state folder included: the resolver ignores them, and every entry point
// that writes refuses a run that sets one (`assertNoLiveOverrides`). Those entry points refuse
// outright, overrides or none, a store given as a UNC (`\\server\share`, `//server/share`) or
// device (`\\?\`, `\\.\`) path, and, on Windows, one with a part Windows rewrites
// (`rewrittenPath`): such a spelling can name the live store where no check of ours can see it.
//
// Exports:
//   memoryEnv(env)                 -> { store, live, stateDir, repoDir, transcriptDir, episodicDir,
//                                       noCommit, now() }
//   liveStore(store)               -> the live store path `store` resolves to, or null
//   liveTranscriptDir(store)       -> the live store's own transcripts folder, or null
//   liveOverrides(store, env)      -> the LIVE_OVERRIDES set while `store` is the live store
//   liveStateDirFor(store)         -> the live state folder that goes with a live store, or null
//   canonical(p), within(p, dir)   -> a path as the file system resolves it; whether p is in dir
//   devicePath(p)                  -> whether p is a UNC or device path (refused by every writer)
//   rewrittenPath(p)               -> whether p has a part Windows rewrites (refused by every
//                                     writer; always false off Windows)
//   assertNoLiveOverrides(entry, env)
//                                  -> null, or the refusal line its entry point prints (exit 3)
//   now(env)                       -> "now": NOVA_NOW (an ISO instant, tests only) or the clock
//   localDate(d), localIso(d), localStamp(d)
//                                  -> `2026-10-19`, `2026-10-19T09:14:03+01:00`, `2026-10-19 09:14`
//   LIVE_OVERRIDES, LIVE_STORE, LIVE_STATE_DIR, LIVE_REPO_DIR, LIVE_TRANSCRIPT_DIR
//
// Node built-ins only, plus nova-config.mjs beside it. British English in prose and comments;
// American English in identifiers.

import { realpathSync, statSync } from 'node:fs';
import { join, dirname, basename, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { mainRepoDir, moduleRepoDir, memoryStoreFor, projectSlug, transcriptDirFor } from './nova-config.mjs';

export const LIVE_REPO_DIR = mainRepoDir();
export const LIVE_TRANSCRIPT_DIR = transcriptDirFor(LIVE_REPO_DIR);
export const LIVE_STORE = memoryStoreFor(LIVE_REPO_DIR);
export const LIVE_STATE_DIR = join(LIVE_REPO_DIR, 'state');

// Every test override: the env names that steer what counts as the owner's words, which ledger
// proves a day processed, what a nightly retire trusts, what the clock says, or that skip the
// store's commit. Each exists for tests. None may be set while a run targets the live store: the
// Directive @-imports that store's index, so a forged anchor there would become a standing rule, a
// forged clock or a forged ledger in another state folder would delete the owner's episodes, and
// the store's git history is the owner's view of what Nova saved. Anywhere else they are harmless.
export const LIVE_OVERRIDES = Object.freeze([
  'NOVA_TRANSCRIPT_DIR', 'NOVA_OWNER_CHAT_ID', 'NOVA_NOW', 'NOVA_ANCHOR_WAIT_MS', 'NOVA_REPO_DIR',
  'NOVA_NO_COMMIT', 'NOVA_STATE_DIR',
]);

// ---------------------------------------------------------------------------
// The live store
// ---------------------------------------------------------------------------

// The repo this file sits in and its main checkout (they differ in a worktree). The memory store
// of each is live.
function liveRepos() {
  const repos = [moduleRepoDir(), LIVE_REPO_DIR];
  return repos.filter((r, i) => repos.indexOf(r) === i);
}

function liveStores() {
  return liveRepos().map((r) => memoryStoreFor(r));
}

// A path as the file system finally resolves it (symlinks, junctions, `..`), case-folded on
// Windows, so no alias of the live store passes for another folder.
export function canonical(p) {
  let real;
  try { real = realpathSync.native(p); } catch { real = resolve(p); }
  real = real.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

// Whether `a` and `b` are the same folder by the file system's identity (volume serial and file
// index on Windows, device and inode elsewhere). False when either can't be stat'ed, or when the
// file system reports no file index.
function sameFile(a, b) {
  try {
    const x = statSync(a, { bigint: true });
    const y = statSync(b, { bigint: true });
    return x.ino !== 0n && x.dev === y.dev && x.ino === y.ino;
  } catch { return false; }
}

// A UNC (`\\server\share`, `//server/share`) or device (`\\?\`, `\\.\`) path.
export function devicePath(p) {
  return /^[\\/]{2}/.test(String(p || ''));
}

// The parts of a path once it is resolved (so `.` and `..` are gone), after its drive or root.
const partsOf = (p) => resolve(p).replace(/\\/g, '/').replace(/^[A-Za-z]:/, '').split('/').filter(Boolean);

// A path with a part Windows rewrites, which Node, git and the file system can each read as a
// different folder: a part ending in a dot or a space (stripped by Windows), always; a part with
// a `:` after the drive (a stream, such as `::$INDEX_ALLOCATION`) or a `~` and a digit (an 8.3
// short name), unless it lies in the path's deepest existing folder and that folder resolves to
// the same file under its real name. A missing part can't be resolved, so one that is a stream
// or a short name is always refused. Other systems rewrite none of these: false there.
const shortOrStream = (part) => part.includes(':') || /~\d/.test(part);
export function rewrittenPath(p) {
  if (process.platform !== 'win32') return false;
  const parts = partsOf(String(p || ''));
  if (parts.some((part) => /[. ]$/.test(part))) return true;
  if (!parts.some(shortOrStream)) return false;
  const { head, rest } = existingAncestor(String(p));
  if (rest.some(shortOrStream)) return true;
  try {
    const real = realpathSync.native(head);
    return !sameFile(head, real) || partsOf(real).some(shortOrStream);
  } catch { return true; }
}

// The deepest folder at or above `p` that exists, and the parts below it.
function existingAncestor(p) {
  let head = resolve(p);
  const rest = [];
  for (;;) {
    try { statSync(head); return { head, rest }; } catch { /* missing: go up */ }
    const up = dirname(head);
    if (up === head) return { head, rest };
    rest.unshift(basename(head));
    head = up;
  }
}

// Whether `a` and `b` name the same folder, either or both of them missing.
function sameFolder(a, b) {
  const x = existingAncestor(a);
  const y = existingAncestor(b);
  const fold = (parts) => (process.platform === 'win32' ? parts.join('/').toLowerCase() : parts.join('/'));
  if (fold(x.rest) !== fold(y.rest)) return false;
  return sameFile(x.head, y.head) || canonical(x.head) === canonical(y.head);
}

// The live store `store` is (in its unresolved form), or null.
export function liveStore(store) {
  return liveStores().find((l) => sameFolder(l, store)) || null;
}

// The transcripts folder of the live store: its own project folder, never a path from env.
export function liveTranscriptDir(store) {
  const live = liveStore(store);
  return live ? dirname(live) : null;
}

// The overrides set while `store` is the live store; empty anywhere else.
export function liveOverrides(store, env = process.env) {
  if (!liveStore(store)) return [];
  return LIVE_OVERRIDES.filter((k) => typeof env[k] === 'string' && env[k] !== '');
}

// What each entry point would have done with an override, for its refusal line.
const REFUSALS = Object.freeze({
  apply: 'anchor in',
  capture: 'write episodes to',
  retain: 'delete from',
  garden: 'reach',
  detect: 'reach',
});

export const DEVICE_REFUSAL = 'refused: the store is given as a UNC or device path, which may be the live store; give its drive path';
export const REWRITE_REFUSAL = 'refused: the store path has a part Windows rewrites (a trailing dot or space, a stream, a short name), which may be the live store; give its plain drive path';

// null when the run may go on; otherwise the line the entry point prints before it exits 3,
// having read and written nothing.
export function assertNoLiveOverrides(entry, env = process.env) {
  if (devicePath(storeOf(env))) return DEVICE_REFUSAL;
  if (rewrittenPath(storeOf(env))) return REWRITE_REFUSAL;
  const names = liveOverrides(storeOf(env), env);
  if (!names.length) return null;
  return `refused: test overrides cannot ${REFUSALS[entry] || 'reach'} the live store (${names.join(', ')})`;
}

// ---------------------------------------------------------------------------
// The resolver
// ---------------------------------------------------------------------------

function storeOf(env) {
  return env.NOVA_STORE || LIVE_STORE;
}

// "Now": NOVA_NOW (an ISO instant, tests) or the clock. The live store always reads the clock.
export function now(env = process.env) {
  const live = liveStore(storeOf(env)) !== null;
  const t = !live && env.NOVA_NOW ? new Date(env.NOVA_NOW) : new Date();
  return Number.isNaN(t.getTime()) ? new Date() : t;
}

// Every path a Memory module reads or writes. Defaults are the live paths, so a test always
// overrides. Against the live store the state folder, repo, transcripts and clock come from the
// live defaults whatever env says (the state folder is the one that goes with the store's
// spelling, liveStateDirFor). Any other store with no NOVA_STATE_DIR gets a `state` folder beside
// it, never the live one, so a stray store can't write into the live digest or event log.
export function memoryEnv(env = process.env) {
  const store = storeOf(env);
  const live = liveStore(store) !== null;
  return {
    store,
    live,
    episodicDir: join(store, 'episodic'),
    stateDir: live ? (liveStateDirFor(store) || LIVE_STATE_DIR) : (env.NOVA_STATE_DIR || besideStore(store)),
    repoDir: (!live && env.NOVA_REPO_DIR) || LIVE_REPO_DIR,
    transcriptDir: liveTranscriptDir(store) || env.NOVA_TRANSCRIPT_DIR || LIVE_TRANSCRIPT_DIR,
    noCommit: !live && Boolean(env.NOVA_NO_COMMIT),
    now: () => now(env),
  };
}

// The state folder of a store that is not live: `state` beside it; `<store>-state` when that
// `state` would be a live state folder (a store spelled straight inside a repo); a folder in the
// OS temp folder when even that lies in one (a store inside a live state folder).
function besideStore(store) {
  const s = resolve(store);
  const liveStates = liveRepos().map((r) => join(r, 'state'));
  const clear = (d) => !liveStates.some((l) => within(d, l) || within(l, d));
  const beside = join(dirname(s), 'state');
  if (clear(beside)) return beside;
  if (clear(`${s}-state`)) return `${s}-state`;
  return join(tmpdir(), 'nova-stray-state', projectSlug(s));
}

// Whether `p` resolves to `dir` or a path inside it (both canonical, so no link or `..` escapes).
export function within(p, dir) {
  const c = canonical(p);
  const d = canonical(dir);
  return c === d || c.startsWith(`${d}/`);
}

// The live state folder that goes with a live store path: the `state/` folder of the repo whose
// store it is.
export function liveStateDirFor(store) {
  const repo = liveRepos().find((r) => sameFolder(memoryStoreFor(r), store));
  return repo ? join(repo, 'state') : null;
}

// ---------------------------------------------------------------------------
// Local time (the machine's zone, as capture files episodes and the owner reads dates)
// ---------------------------------------------------------------------------

const pad = (n) => String(Math.trunc(Math.abs(n))).padStart(2, '0');

export function localDate(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// The local instant with its offset, e.g. 2026-10-19T09:14:03+01:00 (the events log's `ts`, §13).
export function localIso(d) {
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  return `${localDate(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${sign}${pad(off / 60)}:${pad(off % 60)}`;
}

// The digest's stamp, e.g. 2026-10-19 09:14.
export function localStamp(d) {
  return `${localDate(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
