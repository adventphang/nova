// inject-read.mjs — the file-read entry of the memory push (formats §10.1).
//
// A correction beats the stale text it corrects. When Nova reads a file, every active note whose
// `applies_to` covers that file arrives next to it, so she reads the amendment with the text it
// amends. inject.mjs registers this adapter for `PostToolUse` (matcher `Read`) and hands it the
// shared injection core, so the caps, dedupe, framing and log are the per-message push's own.
// A library: no entry point, Node built-ins only.
//
// WHICH FILE. `tool_input.file_path`, with Windows or POSIX separators (`C:\…`, `C:/…`, and on
// Windows Git Bash's `/c/…`), resolved against the event's `cwd` when relative, and matched
// case-insensitively (a push is data, so a loose match costs at most one extra note). It counts
// only inside Nova's repo (NOVA_REPO_DIR) or a git worktree of that repo; any other file brings
// nothing.
//
// WORKTREES. A nova-ship-it build reads the procedure it is fixing in a worktree, which is when a
// bridging note matters most. A file outside the roots is matched as its repo-relative path when
// the nearest ancestor holding a `.git` is a worktree of Nova's repo: a `.git` *file* whose
// `gitdir:` names exactly `<NOVA_REPO_DIR>/.git/worktrees/<name>`. The gitdir is compared, never
// followed, and git is never spawned. A nearer `.git` folder (another repo), a `.git` file
// pointing anywhere else, or none at all brings nothing. Lookups are cached for the run.
//
// WHICH NOTES. An `applies_to` entry is a path relative to the repo (formats §2.2). An entry
// covers the file it names, and an entry ending
// in `/` covers every file under that folder. No ranking: the notes are the ones that amend the
// file. When more than the cap qualify, a note naming the file comes before a folder note, a
// deeper folder before a shallower one, the owner's rulings before other notes, then the newest.
//
// SUBAGENTS COUNT. Procedures are usually run by subagents, so a read inside one (`agent_id`
// set) is served too. A subagent has its own context, so its dedupe is its own: the session id
// and the agent id together.
//
// API
//   readTarget(filePath, { cwd, repo })            -> { root: 'repo', path } | null
//   covers(ref, target)                            -> boolean   one `applies_to` entry
//   notesForRead(notes, target)                    -> [note]    the notes amending it, in order
//   onRead(input, { pushNotes, sessionOf })        -> context | null   the hook entry
//
// Env (formats §1.2, resolved by memory-env.mjs): NOVA_REPO_DIR.
//
// British English in prose and comments; American English in identifiers.

import { posix } from 'node:path';
import { readFileSync, statSync } from 'node:fs';

import { memoryEnv, LIVE_REPO_DIR } from './memory-env.mjs';
import { isObject } from './memory-io.mjs';

// One spelling for every form of a path, case kept: forward slashes, `.` and `..` resolved, no
// trailing slash. Null for anything that isn't a path.
function norm(p) {
  if (typeof p !== 'string' || !p.trim()) return null;
  let s = p.trim().replace(/\\/g, '/');
  s = s.replace(/^\/\/[?.]\//, '');
  const msys = process.platform === 'win32' ? s.match(/^\/([A-Za-z])(\/.*)?$/) : null;
  if (msys) s = `${msys[1]}:${msys[2] || '/'}`;
  s = posix.normalize(s);
  if (s.length > 1 && s.endsWith('/') && !/^[A-Za-z]:\/$/.test(s)) s = s.slice(0, -1);
  return s;
}

// The spelling paths are compared in: norm(), all lower case.
function canon(p) {
  const s = norm(p);
  return s === null ? null : s.toLowerCase();
}

const isAbsolute = (s) => /^[A-Za-z]:\//.test(s) || /^[A-Za-z]:$/.test(s) || s.startsWith('/');

const WORKTREE_CACHE = new Map();
const MAX_DEPTH = 64;

// What the `.git` in `dir` says: 'none', 'repo' (a folder: some repository's own root), 'ours'
// (a file naming one of Nova's worktrees) or 'foreign' (any other file). The gitdir is compared,
// never followed.
function gitMarker(dir, repoWorktrees) {
  const key = `${dir}\n${repoWorktrees}`;
  if (WORKTREE_CACHE.has(key)) return WORKTREE_CACHE.get(key);
  let kind = 'none';
  try {
    const dotGit = `${dir}/.git`;
    const st = statSync(dotGit, { throwIfNoEntry: false });
    if (st && st.isDirectory()) kind = 'repo';
    else if (st) {
      kind = 'foreign';
      const m = st.isFile() ? readFileSync(dotGit, 'utf8').slice(0, 4096).match(/^gitdir:[ \t]*(.+?)[ \t]*$/m) : null;
      const raw = m ? norm(m[1]) : null;
      const target = raw ? canon(isAbsolute(raw) ? raw : `${dir}/${raw}`) : null;
      const name = target ? under(target, repoWorktrees) : null;
      if (name && !name.includes('/')) kind = 'ours';
    }
  } catch { kind = 'foreign'; }
  WORKTREE_CACHE.set(key, kind);
  return kind;
}

// The repo-relative path of a file inside one of Nova's worktrees, or null. `full` is a norm()
// path and `repo` a canon() one; the nearest ancestor holding a `.git` decides.
function worktreePath(full, repo) {
  if (!repo) return null;
  const repoWorktrees = `${repo}/.git/worktrees`;
  let dir = posix.dirname(full);
  for (let depth = 0; depth < MAX_DEPTH; depth++) {
    const kind = gitMarker(dir, repoWorktrees);
    if (kind === 'ours') {
      const rel = under(full.toLowerCase(), dir.toLowerCase());
      return rel && !rel.split('/').includes('..') ? rel : null;
    }
    if (kind !== 'none') return null;
    const up = posix.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
  return null;
}

// The part of `path` under `root`, or null.
function under(path, root) {
  if (!root) return null;
  const base = root.endsWith('/') ? root : `${root}/`;
  return path.startsWith(base) && path.length > base.length ? path.slice(base.length) : null;
}

export function readTarget(filePath, { cwd, repo = LIVE_REPO_DIR } = {}) {
  let full = norm(filePath);
  if (!full) return null;
  if (!isAbsolute(full)) {
    const base = norm(cwd);
    if (!base || !isAbsolute(base)) return null;
    full = norm(`${base}/${full}`);
  }
  const path = full.toLowerCase();
  const repoRoot = canon(repo);
  const inRepo = under(path, repoRoot);
  if (inRepo !== null && !inRepo.split('/').includes('..')) return { root: 'repo', path: inRepo };
  const rel = worktreePath(full, repoRoot);
  return rel ? { root: 'repo', path: rel } : null;
}

// One `applies_to` entry, read in the §2.2 grammar.
function refOf(ref) {
  if (typeof ref !== 'string' || !ref.trim() || ref.includes('\\')) return null;
  const s = ref.trim().toLowerCase();
  if (s.startsWith('/') || /^[a-z]:/.test(s) || s.split('/').some((seg) => seg === '..' || seg === '.')) return null;
  const folder = s.endsWith('/');
  return { root: 'repo', path: folder ? s.slice(0, -1) : s, folder };
}

// How closely an entry covers the target: -1 when it doesn't, otherwise higher is closer (a file
// entry beats any folder, a deeper folder a shallower one).
function closeness(ref, target) {
  const r = refOf(ref);
  if (!r || !target || r.root !== target.root) return -1;
  if (!r.folder) return r.path === target.path ? Number.MAX_SAFE_INTEGER : -1;
  return target.path.startsWith(`${r.path}/`) ? r.path.split('/').length : -1;
}

export function covers(ref, target) {
  return closeness(ref, target) >= 0;
}

export function notesForRead(notes, target) {
  if (!target) return [];
  const scored = [];
  for (const n of notes || []) {
    const refs = Array.isArray(n && n.applies_to) ? n.applies_to : [];
    const best = Math.max(-1, ...refs.map((ref) => closeness(ref, target)));
    if (best >= 0) scored.push({ n, best });
  }
  const ruling = (n) => (n.provenance === 'owner-stated' ? 1 : 0);
  const updated = (n) => String(n.updated || '');
  scored.sort((a, b) => (b.best - a.best)
    || (ruling(b.n) - ruling(a.n))
    || (updated(b.n) < updated(a.n) ? -1 : updated(b.n) > updated(a.n) ? 1 : 0)
    || (String(a.n.slug) < String(b.n.slug) ? -1 : 1));
  return scored.map((s) => s.n);
}

// The hook entry. `pushNotes` is inject.mjs's injection core, `sessionOf` its session reading.
export function onRead(input, { pushNotes, sessionOf }) {
  if (!isObject(input) || input.tool_name !== 'Read' || !isObject(input.tool_input)) return null;
  const env = memoryEnv();
  const target = readTarget(input.tool_input.file_path, { cwd: input.cwd, repo: env.repoDir });
  if (!target) return null;
  const sessionId = sessionOf(input);
  const agent = input.agent_id !== undefined && input.agent_id !== null && String(input.agent_id) ? String(input.agent_id) : null;
  return pushNotes({
    session: agent ? `${sessionId}:${agent}` : sessionId,
    entry: 'read',
    transcriptPath: input.transcript_path,
    select: (notes) => notesForRead(notes, target),
  });
}
