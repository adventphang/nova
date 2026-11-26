// nova-config.mjs — where Nova lives on this machine, and the owner's settings.
//
// Every module that needs the repo, Claude Code's per-project folder, the transcripts or the memory
// store asks here, so all of them agree. Nothing is hard-coded: the repo is found from this file's
// own location (or git's common dir, for a worktree), and Claude Code's folder from the repo path
// by Claude Code's own naming rule. The owner's settings come from `config/nova.json`, written by
// `node ops/setup.mjs`.
//
// Node built-ins only, and it imports nothing outside `state/hooks/`: the mutation checks copy
// modules flat into a temp folder, and this one must travel with them.
//
// Exports:
//   moduleRepoDir()            -> the repo this file sits in
//   mainRepoDir()              -> the main checkout (git's common dir), else moduleRepoDir()
//   projectSlug(dir)           -> Claude Code's folder name for a project path
//   transcriptDirFor(repoDir)  -> ~/.claude/projects/<slug>
//   memoryStoreFor(repoDir)    -> ~/.claude/projects/<slug>/memory
//   readConfig(repoDir)        -> { assistantName, ownerName, ownerTelegramChatId, timezone, offHours }
//   ownerChatId(env)           -> NOVA_OWNER_CHAT_ID in a test world, else the config's
//                                 ownerTelegramChatId, else null
//   inTestWorld(env)           -> whether env points at a test world (below)
//
// CLI: node state/hooks/nova-config.mjs store|transcripts|slug|repo   (for mainRepoDir())
//
// British English in prose and comments; American English in identifiers.

import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

export const DEFAULT_OFF_HOURS = Object.freeze({ start: '22:00', end: '07:30' });

export function moduleRepoDir() {
  return resolve(HERE, '..', '..');
}

let mainRepo = null;

// The main checkout, so a worktree (the Night loop builds in one) reads and writes the same store
// and transcripts as the live session. Git's common dir is `<main>/.git`; anything else (no git,
// a bare layout) falls back to this file's repo.
export function mainRepoDir() {
  if (mainRepo) return mainRepo;
  const own = moduleRepoDir();
  try {
    const out = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: own, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000, windowsHide: true,
    }).trim();
    mainRepo = out && basename(out) === '.git' ? resolve(dirname(out)) : own;
  } catch {
    mainRepo = own;
  }
  return mainRepo;
}

// Claude Code names a project's folder by replacing every character that is not a letter or a
// digit with a hyphen: `C:\Users\sam\nova` -> `C--Users-sam-nova`, `/home/sam/nova` -> `-home-sam-nova`.
export function projectSlug(dir) {
  return resolve(String(dir)).replace(/[^A-Za-z0-9]/g, '-');
}

export function transcriptDirFor(repoDir) {
  return join(homedir(), '.claude', 'projects', projectSlug(repoDir));
}

export function memoryStoreFor(repoDir) {
  return join(transcriptDirFor(repoDir), 'memory');
}

const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const configCache = new Map();

const str = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);

// The owner's settings. A missing or unreadable file, or a missing or malformed field, reads as
// null (Off-hours as the default), so a fresh clone works before setup has run. Never throws.
export function readConfig(repoDir = moduleRepoDir()) {
  const path = join(repoDir, 'config', 'nova.json');
  if (configCache.has(path)) return configCache.get(path);
  let raw = {};
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) raw = parsed;
  } catch { /* missing or invalid: every field null */ }
  const off = raw.offHours && typeof raw.offHours === 'object' ? raw.offHours : {};
  const chat = typeof raw.ownerTelegramChatId === 'number' ? String(raw.ownerTelegramChatId) : str(raw.ownerTelegramChatId);
  const cfg = Object.freeze({
    assistantName: str(raw.assistantName),
    ownerName: str(raw.ownerName),
    ownerTelegramChatId: chat && /^-?\d+$/.test(chat) ? chat : null,
    timezone: str(raw.timezone),
    offHours: Object.freeze({
      start: HHMM.test(off.start) ? off.start : DEFAULT_OFF_HOURS.start,
      end: HHMM.test(off.end) ? off.end : DEFAULT_OFF_HOURS.end,
    }),
  });
  configCache.set(path, cfg);
  return cfg;
}

// A path as the file system resolves it: the deepest folder that exists, through its real path
// (links, junctions, short names), then the missing rest. Forward slashes; case-folded on Windows.
function realish(p) {
  let head = resolve(p);
  const rest = [];
  for (;;) {
    try { statSync(head); break; } catch { /* missing: go up */ }
    const up = dirname(head);
    if (up === head) break;
    rest.unshift(basename(head));
    head = up;
  }
  let real;
  try { real = realpathSync.native(head); } catch { real = head; }
  const s = [real, ...rest].join('/').replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? s.toLowerCase() : s;
}
const inside = (p, dir) => p === dir || p.startsWith(`${dir}/`);

// A test world: NOVA_STORE (the memory suites' signal) or NOVA_LAUNCHER_STATE (the host suites')
// names a folder that is not, does not lie in and does not hold this repo's memory store or state
// folder, nor its main checkout's. The live session sets neither, and .claude/settings.json may
// not set NOVA_OWNER_CHAT_ID (the gate guard and the path gate refuse it), so an override that
// only a test world honours never steers whose word counts there. A UNC or device spelling, or
// on Windows a part Windows rewrites (a trailing dot or space, a stream, a short name), may hide
// the live folder, so it is never a test world.
const rewritten = (p) => process.platform === 'win32'
  && resolve(p).replace(/^[A-Za-z]:/, '').split(/[\\/]/).filter(Boolean).some((x) => /[. ]$/.test(x) || x.includes(':') || /~\d/.test(x));
export function inTestWorld(env = process.env) {
  if (!env || typeof env !== 'object') return false;
  const live = [...new Set([moduleRepoDir(), mainRepoDir()])]
    .flatMap((r) => [memoryStoreFor(r), join(r, 'state')]).map(realish);
  return ['NOVA_STORE', 'NOVA_LAUNCHER_STATE'].some((k) => {
    const v = str(env[k]);
    if (!v || /^[\\/]{2}/.test(v) || rewritten(v)) return false;
    const p = realish(v);
    return !live.some((l) => inside(p, l) || inside(l, p));
  });
}

// The owner's Telegram chat id: NOVA_OWNER_CHAT_ID in a test world (inTestWorld), otherwise the
// config. Null means no Telegram turn is the owner's (setup has not run).
export function ownerChatId(env = process.env) {
  const v = env && typeof env.NOVA_OWNER_CHAT_ID === 'string' ? env.NOVA_OWNER_CHAT_ID.trim() : '';
  return (v && inTestWorld(env) ? v : null) || readConfig().ownerTelegramChatId;
}

const COMMANDS = {
  store: () => memoryStoreFor(mainRepoDir()),
  transcripts: () => transcriptDirFor(mainRepoDir()),
  slug: () => projectSlug(mainRepoDir()),
  repo: () => mainRepoDir(),
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const cmd = COMMANDS[process.argv[2]];
  if (!cmd) {
    process.stderr.write('usage: node state/hooks/nova-config.mjs store|transcripts|slug|repo\n');
    process.exit(2);
  }
  process.stdout.write(`${cmd()}\n`);
}
