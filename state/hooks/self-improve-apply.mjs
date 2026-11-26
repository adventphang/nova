#!/usr/bin/env node
// self-improve-apply.mjs: the Night loop's path gate.
//
// One question, answered in code: may this branch merge? A Lesson's branch is built by a
// nova-ship-it pipeline; before it merges, the pipeline hands this gate the branch's range. The
// gate exits 0 only if no changed path touches the guarded set and no added line carries a secret.
// Everything else is editable (the Directive outside its gate section, the Manual, procedures,
// skills, agents, crons.json, the memory mechanism, tests, the test runner, settings, ops), and
// review, not this gate, judges whether an edit is a good one.
//
// The guarded set waits for the owner's yes in chat, so the unattended Night loop never merges it:
//   - APPROVALS.md, the Approvals register (any change).
//   - EXCLUSIONS.md, the Exclusions register (any change; the loop cannot tell adding from lifting
//     safely enough to merge alone).
//   - .claude/settings.local.json (any change): it overrides settings.json and is gitignored, so a
//     builder could only reach it with `git add -f`.
//   - .claude/hooks/gate-guard.mjs, the hook that holds the live session to the same rule.
//   - state/hooks/self-improve-apply.mjs, this gate.
//   - state/hooks/memory-turns.mjs and state/hooks/nova-config.mjs, the guard's trust base: they
//     decide which transcript turn is the owner's.
//   - config/nova.json (tracked) may change, but not its ownerTelegramChatId.
//   - the gate section of CLAUDE.md: the lines from `<!-- gate:begin -->` to `<!-- gate:end -->`
//     inclusive must be identical at the merge base and at head. A marker missing on either side,
//     or a marker that appears twice, counts as a change.
//   - .claude/settings.json at head must still wire the gate guard exactly (a PreToolUse entry
//     with the exact matcher holding a command hook whose command is exactly GUARD_COMMAND, with a
//     timeout of at least GUARD_MIN_TIMEOUT seconds: a hook that times out fails open), must not
//     set disableAllHooks, and must not set NOVA_OWNER_CHAT_ID in its env. A head that does not
//     parse is refused.
//   - any path outside the repo, or containing '..'.
//   - on Windows, any path in a spelling Windows rewrites (an 8.3 short name, a ':' stream, a
//     trailing dot or space on any part): it could name a guarded file under another name.
// A path is judged by its own name and, when the checkout holds a symlinked or junctioned folder
// on its way, by the repo path it reaches too.
// And a range whose added lines carry a secret-shaped token is refused (the value is never
// printed).
//
// Invocation:
//   node state/hooks/self-improve-apply.mjs --base <ref> [--head <ref>] [--repo <dir>]
//       Reads `git diff` from the merge base of base and head to head (default HEAD), so a commit
//       that landed on base after the branch left it is not counted as the branch's. Renames count
//       as a delete plus an add, so moving a guarded file away is caught.
//   node state/hooks/self-improve-apply.mjs --paths-file <file|->  [--repo <dir>]
//       A newline-separated list of changed paths, no diff. The path rules apply; the secret scan
//       is skipped, and CLAUDE.md, .claude/settings.json and config/nova.json are refused because
//       their content cannot be compared without --base.
// Exit codes: 0 allowed; 1 refused (reasons on stdout); 2 the gate itself failed or bad usage.
// The gate fails closed: an error is never an allow.
// Env: NOVA_REPO_DIR overrides the repo root (default: the repo this file sits in).

import { readFileSync, realpathSync, statSync } from 'node:fs';
import { resolve, dirname, basename, isAbsolute, join, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const IS_ENTRYPOINT =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

const DEFAULT_REPO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export const GATE_BEGIN = '<!-- gate:begin -->';
export const GATE_END = '<!-- gate:end -->';
export const GUARD_MATCHER = '^(Edit|Write|MultiEdit|Bash|PowerShell)$';
export const GUARD_SCRIPT = '.claude/hooks/gate-guard.mjs';
export const GUARD_COMMAND = `node "$CLAUDE_PROJECT_DIR/${GUARD_SCRIPT}"`;
export const GUARD_MIN_TIMEOUT = 10;

// Refused on any change. A trailing '/' would be a directory prefix.
export const ALWAYS_REFUSED = [
  { path: 'APPROVALS.md', why: 'the Approvals register; it changes only after the owner\'s yes' },
  { path: 'EXCLUSIONS.md', why: 'the Exclusions register; it changes only after the owner\'s yes' },
  { path: '.claude/settings.local.json', why: 'local overrides of settings.json' },
  { path: GUARD_SCRIPT, why: 'the gate guard' },
  { path: 'state/hooks/self-improve-apply.mjs', why: 'this path gate' },
  { path: 'state/hooks/memory-turns.mjs', why: 'the gate guard\'s judge of which turn is the owner\'s' },
  { path: 'state/hooks/nova-config.mjs', why: 'the gate guard\'s source of the owner\'s chat id' },
];

// Files the gate reads by content. In --paths-file mode they cannot be compared, so they refuse.
const CONTENT_CHECKED = ['CLAUDE.md', '.claude/settings.json', 'config/nova.json'];

// An added line carrying a secret-shaped token is refused.
const SECRET_SHAPE = [
  /\b(AKIA|ASIA)[0-9A-Z]{16}\b/,                 // AWS key id
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,          // PEM
  /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/,            // Slack token
  /\bgh[pousr]_[0-9A-Za-z]{30,}\b/,              // GitHub token
  /\bgithub_pat_[0-9A-Za-z_]{30,}\b/,            // GitHub fine-grained token
  /\bsk-ant-[0-9A-Za-z_-]{20,}/,                 // Anthropic key
  /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/,              // Telegram bot token
  /"?client_secret"?\s*[:=]\s*['"][^'"]{12,}/i,  // client secret
];
export function carriesSecret(text) {
  const t = String(text || '');
  return SECRET_SHAPE.some((re) => re.test(t));
}

// ---------------------------------------------------------------------------
// Paths.
// ---------------------------------------------------------------------------

const fold = (s) => (process.platform === 'win32' ? s.toLowerCase() : s);

// Repo-relative, forward slashes, no leading './'. Null for a path outside the repo or one that
// climbs out of it.
export function normalisePath(p, repoDir) {
  let s = String(p || '').trim().replace(/\\/g, '/');
  if (!s) return null;
  if (isAbsolute(s) || /^[A-Za-z]:/.test(s)) {
    const rel = relative(resolve(repoDir), resolve(s)).replace(/\\/g, '/');
    if (!rel || rel.startsWith('..') || isAbsolute(rel) || /^[A-Za-z]:/.test(rel)) return null;
    s = rel;
  }
  s = s.replace(/^(\.\/)+/, '').replace(/\/{2,}/g, '/');
  if (s.split('/').includes('..')) return null;
  return s || null;
}

// On Windows, a path part Windows rewrites before it reaches the file: a trailing dot or space, a
// ':' stream, an 8.3 short name. Git never needs one, so a range that holds one is refused.
export function rewrittenPath(p, platform = process.platform) {
  if (platform !== 'win32') return false;
  const parts = String(p).replace(/\\/g, '/').replace(/^[A-Za-z]:/, '').split('/').filter((x) => x && x !== '.' && x !== '..');
  return parts.some((x) => /[. ]$/.test(x) || x.includes(':') || /~\d/.test(x));
}

// A path as the file system resolves it: the deepest part that exists, through its real path
// (links, junctions, short names), then the missing rest. Forward slashes.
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
  return [real, ...rest].join('/').replace(/\\/g, '/').replace(/\/+$/, '');
}

// The repo path a repo-relative path reaches through the checkout's links, or null when it is the
// same path or leaves the repo (then its own name is what is judged).
export function reachedPath(rel, repoDir) {
  const root = realish(repoDir);
  const rr = relative(root, realish(join(repoDir, rel))).replace(/\\/g, '/');
  if (!rr || rr.startsWith('..') || isAbsolute(rr) || /^[A-Za-z]:/.test(rr)) return null;
  return fold(rr) === fold(rel) ? null : rr;
}

// `entry` ending in '/' covers a directory; otherwise it names one file (and anything beneath a
// directory of that name). Case-insensitive on Windows, whose file system is.
export function covers(entry, path) {
  const e = fold(String(entry).replace(/\\/g, '/').replace(/^(\.\/)+/, ''));
  const p = fold(path);
  if (!e) return false;
  if (p === e.replace(/\/+$/, '')) return true;
  return p.startsWith(e.replace(/\/*$/, '/'));
}

// Pure: changed paths in, verdict out. `mode` 'paths' refuses the content-checked files.
export function checkPaths(paths, { repoDir = DEFAULT_REPO_DIR, mode = 'range', platform = process.platform } = {}) {
  const reasons = [];
  for (const raw of paths) {
    if (rewrittenPath(raw, platform)) {
      reasons.push(`${String(raw).trim()}: spelt in a form Windows rewrites (a short name, a stream, a trailing dot or space)`);
      continue;
    }
    const p = normalisePath(raw, repoDir);
    if (p === null) { reasons.push(`${String(raw).trim()}: outside the repo`); continue; }
    const reached = reachedPath(p, repoDir);
    const names = reached ? [p, reached] : [p];
    const shown = reached ? `${p} (reaching ${reached})` : p;
    const refused = ALWAYS_REFUSED.find((r) => names.some((n) => covers(r.path, n)));
    if (refused) { reasons.push(`${shown}: ${refused.path} is never merged by the Night loop (${refused.why})`); continue; }
    const content = CONTENT_CHECKED.find((c) => names.some((n) => covers(c, n)));
    if (content && (mode === 'paths' || (reached && covers(content, reached)))) {
      reasons.push(mode === 'paths' ? `${shown}: its guarded content cannot be compared without --base`
        : `${shown}: it reaches a file judged by content through a link, so its content cannot be compared`);
    }
  }
  return { ok: reasons.length === 0, reasons };
}

// ---------------------------------------------------------------------------
// Content rules.
// ---------------------------------------------------------------------------

// The gate section of a Directive text: the marker lines and everything between, or null when the
// markers are missing, doubled or out of order.
export function gateRegion(text) {
  if (typeof text !== 'string') return null;
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const begins = lines.flatMap((l, i) => (l.trim() === GATE_BEGIN ? [i] : []));
  const ends = lines.flatMap((l, i) => (l.trim() === GATE_END ? [i] : []));
  if (begins.length !== 1 || ends.length !== 1 || ends[0] < begins[0]) return null;
  return lines.slice(begins[0], ends[0] + 1).map((l) => l.trimEnd()).join('\n');
}

// Did the gate section change between two Directive texts? A missing section on either side is a change.
export function gateRegionChanged(baseText, headText) {
  const a = gateRegion(baseText);
  const b = gateRegion(headText);
  return a === null || b === null || a !== b;
}

// Does a settings.json text still wire the gate guard? → { ok, why? }
export function settingsKeepGuard(text) {
  let s;
  try { s = JSON.parse(text); } catch { return { ok: false, why: 'it does not parse as JSON' }; }
  if (!s || typeof s !== 'object') return { ok: false, why: 'it is not a JSON object' };
  if (s.disableAllHooks) return { ok: false, why: 'it sets disableAllHooks' };
  if (s.env && typeof s.env === 'object' && Object.hasOwn(s.env, 'NOVA_OWNER_CHAT_ID')) {
    return { ok: false, why: 'it sets NOVA_OWNER_CHAT_ID, which would choose whose yes counts' };
  }
  const pre = s.hooks && Array.isArray(s.hooks.PreToolUse) ? s.hooks.PreToolUse : [];
  const wired = pre.some((e) => e && e.matcher === GUARD_MATCHER && Array.isArray(e.hooks)
    && e.hooks.some((h) => h && h.type === 'command' && h.command === GUARD_COMMAND
      && typeof h.timeout === 'number' && h.timeout >= GUARD_MIN_TIMEOUT));
  return wired ? { ok: true } : {
    ok: false,
    why: `it no longer wires the gate guard exactly (PreToolUse, matcher ${GUARD_MATCHER}, command ${GUARD_COMMAND}, timeout >= ${GUARD_MIN_TIMEOUT})`,
  };
}

// The owner's chat id in a config/nova.json text, as nova-config.mjs reads it: a number and its
// string are one id; a missing, unparseable or malformed one is null.
function chatIdOf(text) {
  if (typeof text !== 'string') return null;
  let o;
  try { o = JSON.parse(text); } catch { return null; }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  const v = typeof o.ownerTelegramChatId === 'number' ? String(o.ownerTelegramChatId)
    : typeof o.ownerTelegramChatId === 'string' ? o.ownerTelegramChatId.trim() : '';
  return /^-?\d+$/.test(v) ? v : null;
}

// Did ownerTelegramChatId change between two config/nova.json texts (null: no file)?
export function novaChatIdChanged(baseText, headText) {
  return chatIdOf(baseText) !== chatIdOf(headText);
}

// Added lines of a unified diff, with the file each came from. The value of a secret is never
// kept: only the file and the line number leave this function.
export function secretHits(diff) {
  const hits = [];
  let file = null;
  let newLine = 0;
  for (const line of String(diff || '').split(/\r?\n/)) {
    if (line.startsWith('+++ ')) { file = line.slice(4).replace(/^b\//, '').replace(/^"|"$/g, ''); continue; }
    if (line.startsWith('--- ')) continue;
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(line);
    if (h) { newLine = Number(h[1]) - 1; continue; }
    if (line.startsWith('+')) {
      newLine++;
      if (carriesSecret(line.slice(1))) hits.push({ file, line: newLine });
    } else if (!line.startsWith('-')) {
      newLine++;
    }
  }
  return hits;
}

// ---------------------------------------------------------------------------
// git plumbing.
// ---------------------------------------------------------------------------
function git(repoDir, args) {
  const r = spawnSync('git', ['-C', repoDir, '-c', 'core.quotepath=off', ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  if (r.error) throw new Error(`git ${args[0]} failed: ${r.error.message}`);
  if (r.status !== 0) throw new Error(`git ${args[0]} exited ${r.status}: ${(r.stderr || '').trim().slice(0, 200)}`);
  return r.stdout;
}
function gitShowOrNull(repoDir, ref, path) {
  const r = spawnSync('git', ['-C', repoDir, 'show', `${ref}:${path}`], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  return !r.error && r.status === 0 ? r.stdout : null;
}

// The whole check for what `head` adds to `base`: the diff from their merge base, the same
// three-dot range the merge step commits.
export function checkRange(repoDir, base, head = 'HEAD') {
  const mergeBase = git(repoDir, ['merge-base', base, head]).trim();
  const names = git(repoDir, ['diff', '--name-only', '--no-renames', '-z', `${mergeBase}..${head}`])
    .split('\0').filter(Boolean);
  const reasons = [...checkPaths(names, { repoDir }).reasons];
  const changed = (file) => names.some((n) => { const p = normalisePath(n, repoDir); return p !== null && covers(file, p); });

  if (changed('CLAUDE.md')
    && gateRegionChanged(gitShowOrNull(repoDir, mergeBase, 'CLAUDE.md'), gitShowOrNull(repoDir, head, 'CLAUDE.md'))) {
    reasons.push('CLAUDE.md: the gate section (between the gate markers) changed; it waits for the owner\'s yes');
  }
  if (changed('config/nova.json')
    && novaChatIdChanged(gitShowOrNull(repoDir, mergeBase, 'config/nova.json'), gitShowOrNull(repoDir, head, 'config/nova.json'))) {
    reasons.push('config/nova.json: ownerTelegramChatId changed; whose yes counts waits for the owner\'s yes');
  }
  if (changed('.claude/settings.json')) {
    const headText = gitShowOrNull(repoDir, head, '.claude/settings.json');
    const v = headText === null ? { ok: false, why: 'it is deleted' } : settingsKeepGuard(headText);
    if (!v.ok) reasons.push(`.claude/settings.json: ${v.why}`);
  }
  const diff = git(repoDir, ['diff', '-U0', '--no-renames', `${mergeBase}..${head}`]);
  for (const h of secretHits(diff)) {
    reasons.push(`${h.file}:${h.line}: an added line carries a secret-shaped token (value not shown)`);
  }
  return { ok: reasons.length === 0, reasons, paths: names.length };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const out = { base: null, head: null, pathsFile: null, repo: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const eq = a.startsWith('--') ? a.indexOf('=') : -1;
    const key = eq > 0 ? a.slice(2, eq) : a.slice(2);
    const val = () => (eq > 0 ? a.slice(eq + 1) : argv[++i] || null);
    if (key === 'base') out.base = val();
    else if (key === 'head') out.head = val();
    else if (key === 'paths-file') out.pathsFile = val();
    else if (key === 'repo') out.repo = val();
  }
  return out;
}

function report(verdict, count) {
  if (verdict.ok) {
    console.log(`self-improve-apply: ALLOW ${count} path(s)`);
    return 0;
  }
  console.log(`self-improve-apply: REFUSE ${verdict.reasons.length} reason(s)`);
  for (const r of verdict.reasons) console.log(`- ${r}`);
  return 1;
}

export function main(argv) {
  const args = parseArgs(argv);
  const repoDir = args.repo || process.env.NOVA_REPO_DIR || DEFAULT_REPO_DIR;
  if (args.base) {
    const v = checkRange(repoDir, args.base, args.head || 'HEAD');
    return report(v, v.paths);
  }
  if (args.pathsFile) {
    const text = args.pathsFile === '-' ? readFileSync(0, 'utf8') : readFileSync(args.pathsFile, 'utf8');
    const paths = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    return report(checkPaths(paths, { repoDir, mode: 'paths' }), paths.length);
  }
  console.log('self-improve-apply: usage: --base <ref> [--head <ref>] | --paths-file <file|-> [--repo <dir>]');
  return 2;
}

// Fails closed: a gate that errors has not allowed anything. Runs only as a CLI.
if (IS_ENTRYPOINT) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (err) {
    console.log(`self-improve-apply: gate failed, so REFUSE: ${err && err.message ? err.message : err}`);
    process.exit(2);
  }
}
