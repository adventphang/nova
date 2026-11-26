// memory-test-world.mjs — shared helpers for the Memory suites (not a suite itself).
//
// Builds a throwaway world: a memory store (optionally its own git repo), a state folder and a
// scratch root, all under the OS temp folder. Entrypoints run as their own processes against it
// through the env overrides in formats §1.2, so a suite asserts only on what a process prints
// and writes. Notes are written as text here, not through memory-notes.mjs, so a fixture never
// depends on the serialiser it tests. Every name is invented.
//
// British English in prose and comments; American English in identifiers.

import { mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { memoryEnv, within, LIVE_STATE_DIR, LIVE_TRANSCRIPT_DIR, LIVE_OVERRIDES } from './memory-env.mjs';
import { projectSlug } from './nova-config.mjs';
import { testTemp } from './test-temp.mjs';

const HERE = import.meta.dirname;

// The owner's Telegram chat id in every fixture: fake, set through NOVA_OWNER_CHAT_ID.
export const FAKE_OWNER_CHAT = '100200300';

// The world's transcripts folder starts empty, so no save anchors unless a test writes a
// transcript; the session id the harness sets in a real Bash child is removed, and a lagging
// transcript is not waited for unless a test asks.
export function world({ notes = {}, repo = false } = {}) {
  const root = testTemp('nova-mem-');
  const store = join(root, 'memory');
  const stateDir = join(root, 'state');
  const transcripts = join(root, 'transcripts');
  mkdirSync(join(store, 'episodic'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(transcripts, { recursive: true });
  writeFileSync(join(store, 'MEMORY.md'), '# Memory Index\n');
  for (const [slug, text] of Object.entries(notes)) writeFileSync(join(store, `${slug}.md`), text);
  const w = {
    root, store, stateDir, transcripts,
    env: {
      NOVA_STORE: store, NOVA_STATE_DIR: stateDir, NOVA_NO_COMMIT: '1',
      NOVA_TRANSCRIPT_DIR: transcripts, NOVA_OWNER_CHAT_ID: FAKE_OWNER_CHAT,
      NOVA_ANCHOR_WAIT_MS: '0', CLAUDE_CODE_SESSION_ID: undefined,
      // The repo root points into the world too, so no save reads the live one.
      NOVA_REPO_DIR: join(root, 'nova'),
    },
    // A transcript of `records` (objects, one JSON line each) for session `session`.
    transcript: (records, session = '00000000-0000-4000-8000-0000000000aa') => {
      const path = join(transcripts, `${session}.jsonl`);
      writeFileSync(path, records.map((r) => JSON.stringify(r)).join('\n') + '\n');
      return path;
    },
    // An episode day file, written as given.
    episodes: (date, text) => writeFileSync(join(store, 'episodic', `${date}.md`), text),
    note: (slug) => readFileSync(join(store, `${slug}.md`), 'utf8'),
    has: (slug) => existsSync(join(store, `${slug}.md`)),
    index: () => readFileSync(join(store, 'MEMORY.md'), 'utf8'),
    state: (name) => (existsSync(join(stateDir, name)) ? readFileSync(join(stateDir, name), 'utf8') : ''),
    events: () => w.state('memory-events.jsonl').split('\n').filter(Boolean).map((l) => JSON.parse(l)),
    git: (...args) => git(store, ...args),
  };
  if (repo) {
    git(store, 'init', '-q');
    git(store, 'add', '-A');
    git(store, 'commit', '-q', '-m', 'seed');
    delete w.env.NOVA_NO_COMMIT;
  }
  return w;
}

// Rebuilds RULINGS.md from the store's notes as they stand (apply.mjs's index-only rebuild) and
// commits it at instant `at`, making the store a git repo first if it isn't one. The per-message
// push reads the blob of the last commit before a session's load as the copy that session loaded
// (inject.mjs `loadedSheet`).
export function commitSheet(w, at) {
  const r = run(w, ['--deltas', '-', '--date', at.slice(0, 10)], []);
  if (r.status !== 0) throw new Error(`index-only rebuild: ${r.stdout}${r.stderr}`);
  if (!existsSync(join(w.store, '.git'))) git(w.store, 'init', '-q');
  git(w.store, 'add', '--', 'RULINGS.md');
  const c = spawnSync('git', ['-C', w.store, '-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '-m', 'sheet', '--', 'RULINGS.md'], {
    encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at },
  });
  if (c.status !== 0) throw new Error(`git commit: ${c.stderr}`);
}

export function git(dir, ...args) {
  const r = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

// Runs a Memory entrypoint (default apply.mjs) against the world. `input` goes to stdin; an
// object is sent as JSON.
export function run(w, args, input, { script = 'apply.mjs', env = {} } = {}) {
  const e = { ...process.env, ...w.env, ...env };
  for (const [k, v] of Object.entries(e)) if (v === undefined) delete e[k];
  const reached = liveReached(e);
  if (reached) throw new Error(`test run would reach Nova's live ${reached}; give the run its own state folder and transcripts (store ${e.NOVA_STORE})`);
  return spawnSync(process.execPath, [join(HERE, script), ...args], {
    encoding: 'utf8',
    env: e,
    input: input === undefined ? undefined : (typeof input === 'string' ? input : JSON.stringify(input)),
  });
}

// A run whose env leaves Nova's live state folder or transcripts as the fallback throws before it
// starts. A store memory-env.mjs doesn't take for the live store gets a state folder beside it,
// but the live transcripts when NOVA_TRANSCRIPT_DIR is unset, and a store spelled inside the repo
// would put its state there too; this check catches both. The paths are resolved as the child
// would, under its home folder.
function liveReached(e) {
  const saved = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };
  const put = (k, v) => { if (v === undefined) delete process.env[k]; else process.env[k] = v; };
  put('USERPROFILE', e.USERPROFILE);
  put('HOME', e.HOME);
  let m;
  try { m = memoryEnv(e); } finally { put('USERPROFILE', saved.USERPROFILE); put('HOME', saved.HOME); }
  if (within(m.stateDir, LIVE_STATE_DIR)) return `state folder (${m.stateDir})`;
  if (within(m.transcriptDir, LIVE_TRANSCRIPT_DIR)) return `transcripts (${m.transcriptDir})`;
  return null;
}

// Whether run(w, …, { env }) would refuse to start, without starting it.
export const wouldReachLive = (w, env = {}) => {
  const e = { ...process.env, ...w.env, ...env };
  for (const [k, v] of Object.entries(e)) if (v === undefined) delete e[k];
  return liveReached(e) !== null;
};

// A note as apply.mjs writes it (formats §2.1). Overrides replace any key.
export function makeNote(slug, o = {}) {
  const f = {
    description: `hook for ${slug}`, type: 'feedback', kind: 'lesson', subject: 'test-subject',
    provenance: 'self', ruling: null, anchor: null, anchor_episode: null, ruled_at: null, applies_to: '[]', routed_to: 'memory',
    status: 'active', pinned: 'false', valid_from: null, valid_until: null, review_after: null,
    supersedes: null, superseded_by: null, created: '2026-10-01', updated: '2026-10-01',
    body: `Body of ${slug}.`, ...o,
  };
  const v = (x) => (x === null ? 'null' : x);
  return [
    '---', `name: ${slug}`, `description: ${f.description}`, 'metadata:',
    `  type: ${v(f.type)}`, `  kind: ${v(f.kind)}`, `  subject: ${v(f.subject)}`,
    `  provenance: ${v(f.provenance)}`, `  ruling: ${f.ruling === null ? 'null' : JSON.stringify(f.ruling)}`,
    `  anchor: ${v(f.anchor)}`, `  anchor_episode: ${v(f.anchor_episode)}`, `  ruled_at: ${v(f.ruled_at)}`, `  applies_to: ${f.applies_to}`, `  routed_to: ${v(f.routed_to)}`,
    `  status: ${v(f.status)}`, `  pinned: ${f.pinned}`, `  valid_from: ${v(f.valid_from)}`,
    `  valid_until: ${v(f.valid_until)}`, `  review_after: ${v(f.review_after)}`,
    `  supersedes: ${v(f.supersedes)}`, `  superseded_by: ${v(f.superseded_by)}`,
    `  created: ${v(f.created)}`, `  updated: ${v(f.updated)}`, '---', f.body, '',
  ].join('\n');
}

// A /remember input carrying the required fields, which `o` extends or replaces.
export function saveInput(slug, o = {}) {
  return { slug, rule: `Rule for ${slug}`, kind: 'lesson', subject: 'test-subject', routed_to: 'memory', ...o };
}

// A live store a test may write: a throwaway copy of Nova's repo (its state/hooks modules, a git
// repo of its own) and a throwaway home folder. Its scripts run from the copy with USERPROFILE and
// HOME pointed at that home, so the copy's memory-env.mjs takes <home>/.claude/projects/<the
// copy's slug>/memory for the live store and <copy>/state for the live state folder, exactly as a
// real install would. Every write a live-store test provokes (a refusal event, a health log, a
// capture run) lands in the copy, never in the real repo's state/ or a live Nova's.
//   w.run(args, input, { script, env })  -> spawnSync of the copy's script; no NOVA_* from the
//                                          test process leaks in, and an env value undefined unsets
//   w.contained                          -> the overrides a non-live probe needs to stay in the copy
export function liveRepo() {
  const root = testTemp('nova-live-');
  const repo = join(root, 'repo');
  const hooks = join(repo, 'state', 'hooks');
  mkdirSync(hooks, { recursive: true });
  for (const f of readdirSync(HERE)) {
    if (f.endsWith('.mjs') && !/\.(test|mutation-check)\.mjs$/.test(f)) copyFileSync(join(HERE, f), join(hooks, f));
  }
  // Its own git repo, so the copy's mainRepoDir() is the copy, whatever folder holds the temp dir.
  git(repo, 'init', '-q');
  const home = join(root, 'home');
  const projects = join(home, '.claude', 'projects', projectSlug(repo));
  const store = join(projects, 'memory');
  const stateDir = join(repo, 'state');
  const probeState = join(root, 'probe-state');
  mkdirSync(join(store, 'episodic'), { recursive: true });
  mkdirSync(probeState, { recursive: true });
  writeFileSync(join(store, 'MEMORY.md'), '# Memory Index\n');
  // The live store commits every write, so this one is a repo of its own.
  git(store, 'init', '-q');
  git(store, 'config', 'user.name', 't');
  git(store, 'config', 'user.email', 't@example.test');
  git(store, 'add', '-A');
  git(store, 'commit', '-q', '-m', 'seed');
  const env = { USERPROFILE: home, HOME: home, NOVA_STORE: store, CLAUDE_CODE_SESSION_ID: undefined };
  for (const k of LIVE_OVERRIDES) env[k] = undefined;
  const w = {
    root, repo, hooks, home, projects, store, stateDir, env,
    contained: { NOVA_STATE_DIR: probeState, NOVA_TRANSCRIPT_DIR: root, NOVA_REPO_DIR: join(root, 'nova') },
    run: (args, input, { script = 'apply.mjs', env: extra = {} } = {}) => {
      const e = { ...process.env };
      for (const k of Object.keys(e)) if (k.startsWith('NOVA_')) delete e[k];
      Object.assign(e, w.env, extra);
      for (const [k, v] of Object.entries(e)) if (v === undefined) delete e[k];
      // From inside the copy: a store spelled as a relative path (`\\?\C:\memory` is one off
      // Windows) then resolves into the copy, and so does the state folder beside it.
      return spawnSync(process.execPath, [join(hooks, script), ...args], {
        encoding: 'utf8', env: e, cwd: repo,
        input: input === undefined ? undefined : (typeof input === 'string' ? input : JSON.stringify(input)),
      });
    },
    has: (slug) => existsSync(join(store, `${slug}.md`)),
    events: () => (existsSync(join(stateDir, 'memory-events.jsonl'))
      ? readFileSync(join(stateDir, 'memory-events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []),
    git: (...args) => git(store, ...args),
  };
  return w;
}
