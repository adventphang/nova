#!/usr/bin/env node
// gate-guard.mjs — PreToolUse guard on the things that are Doors when Nova changes herself: the
// gate section of CLAUDE.md, APPROVALS.md (granting or narrowing), EXCLUSIONS.md (lifting), this
// guard with its wiring in .claude/settings.json (plus .claude/settings.local.json), the Night
// loop's path gate (state/hooks/self-improve-apply.mjs), what the guard trusts
// (state/hooks/memory-turns.mjs, state/hooks/nova-config.mjs and the owner's chat id in
// config/nova.json), and re-pairing Telegram (a shell command running ops/setup.mjs telegram once
// an owner chat id is set; the first pairing, with none set, passes).
//
// A file tool's path is compared canonically: the real path of its nearest existing ancestor plus
// the rest, against the same for each guarded path, and an existing file also by its identity
// (device and inode), so an alias (a symlinked or junctioned folder, a file link, a hard link)
// reaches the same verdict as the plain name. On Windows a path in a spelling Windows rewrites (an
// 8.3 short name the file system cannot expand, a ':' stream, a trailing dot or space, a UNC or
// device path) is refused outright, whatever it names, and so is a shell write naming a short name.
//
// Each guarded change has a gate code: "G-" and the first 6 base32 characters of
// sha256(target path + "\n" + the proposed content), the content normalised only for line endings
// and trailing whitespace. The proposed content is the whole file as the call would leave it, or,
// for a shell call, the command. A denial gives the code. The change goes through only when the
// owner's latest authenticated turn in this session's transcript is a bare yes at most 15 minutes
// old, Nova's latest message to the owner before that yes, on either channel (her latest Telegram
// reply, or her latest text the Claude app shows), carries that exact code and follows the owner's
// previous turn, and the call now being made hashes to the same code. So the yes covers exactly the change shown: change
// it and the code changes. The owner's yes is a turn only their Telegram chat or their Claude app
// can write (memory-turns.mjs proves which), so the guard needs no token and no state file.
//
// Wiring (.claude/settings.json), checked exactly: PreToolUse, matcher
//   ^(Edit|Write|MultiEdit|Bash|PowerShell)$, a command hook whose command is
//   node "$CLAUDE_PROJECT_DIR/.claude/hooks/gate-guard.mjs", timeout at least 10 (a hook that times
//   out fails open). settings.json must not set NOVA_OWNER_CHAT_ID in its env.
// Output: deny = one hookSpecificOutput JSON line, exit 0; allow = nothing, exit 0.
// Unparseable stdin or an untargeted call fails open; any error once a target is known denies.
// Known bypasses (docs/adr/0005-self-change-and-the-gate-guard.md): a script that never names the
// file, a branch merge (the Night loop's path gate covers those), a user-level disableAllHooks,
// another PreToolUse hook that rewrites the tool input after this one allows it.
// The Directive binds whether or not this hook fires.
//
// British English in prose and comments; American English in identifiers.

import { readFileSync, existsSync, statSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const MODULE_REPO = resolve(HERE, '..', '..');

export const GUARD_MATCHER = '^(Edit|Write|MultiEdit|Bash|PowerShell)$';
export const GUARD_SCRIPT = '.claude/hooks/gate-guard.mjs';
export const GUARD_COMMAND = `node "$CLAUDE_PROJECT_DIR/${GUARD_SCRIPT}"`;
export const GUARD_MIN_TIMEOUT = 10;
export const GATE_BEGIN = '<!-- gate:begin -->';
export const GATE_END = '<!-- gate:end -->';
const YES_RE = /^\s*(yes|yep|yeah|approve|approved|go|go ahead|do it|send it)\s*[.!]*\s*$/i;
const YES_MAX_AGE_MS = 15 * 60 * 1000;
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

// Each guarded target: its repo-relative path, its label, the basename a shell command names it
// by, and how a change is judged (old and new text, LF-normalised) -> true when it needs a yes.
const changed = (o, n) => o !== n;
const TARGETS = [
  { rel: 'CLAUDE.md', label: 'CLAUDE.md gate section', guarded: gateRegionChanged },
  { rel: 'APPROVALS.md', label: 'APPROVALS.md', guarded: (o, n) => !isSubsequence(lines(n), lines(o)) },
  { rel: 'EXCLUSIONS.md', label: 'EXCLUSIONS.md', guarded: exclusionLifted },
  { rel: GUARD_SCRIPT, label: 'the gate guard', guarded: changed },
  { rel: 'state/hooks/self-improve-apply.mjs', label: 'state/hooks/self-improve-apply.mjs (the Night loop\'s path gate)', guarded: changed },
  { rel: '.claude/settings.json', label: '.claude/settings.json', guarded: (_o, n) => !keepsGuardWiring(n) },
  { rel: '.claude/settings.local.json', label: '.claude/settings.local.json', guarded: changed },
  { rel: 'state/hooks/memory-turns.mjs', label: 'state/hooks/memory-turns.mjs (the gate guard\'s judge of the owner\'s turns)', guarded: changed },
  { rel: 'state/hooks/nova-config.mjs', label: 'state/hooks/nova-config.mjs (the gate guard\'s source of the owner\'s chat id)', guarded: changed },
  { rel: 'config/nova.json', label: 'the owner\'s chat id in config/nova.json', guarded: (o, n) => chatIdOf(o) !== chatIdOf(n) },
];
const byRel = (rel) => TARGETS.find((t) => t.rel === rel);
// Re-pairing Telegram rebinds whose chat is the owner's; its code hashes the command.
const REPAIR = { rel: 'ops/setup.mjs telegram', label: 'Re-pairing Telegram (ops/setup.mjs telegram, which rebinds whose chat is the owner\'s)' };
const REPAIR_RE = /\bsetup\.mjs\b[^|;&\n]*\btelegram\b/i;
// A short (8.3) file name with an extension, as a shell command would spell one: APPROV~1.MD.
const SHORT_NAME_RE = /~\d+\.[A-Za-z0-9]{1,3}\b/;

// The basename a shell command names, and the target it means. settings.json is the one basename
// that another (settings.local.json) contains, so it is read last.
const SHELL_NAMES = [
  ['settings.local.json', '.claude/settings.local.json'],
  ['gate-guard.mjs', GUARD_SCRIPT],
  ['self-improve-apply.mjs', 'state/hooks/self-improve-apply.mjs'],
  ['memory-turns.mjs', 'state/hooks/memory-turns.mjs'],
  ['nova-config.mjs', 'state/hooks/nova-config.mjs'],
  ['nova.json', 'config/nova.json'],
  ['APPROVALS.md', 'APPROVALS.md'],
  ['EXCLUSIONS.md', 'EXCLUSIONS.md'],
  ['CLAUDE.md', 'CLAUDE.md'],
  ['settings.json', '.claude/settings.json'],
];
const WRITE_SIGNALS = [
  />/, /\btee\b/, /\bsed\b[^|;]*\s-i/, /\bperl\b[^|;]*\s-i/, /\b(mv|cp|rm|truncate|install|ln)\b/,
  /Set-Content/i, /Add-Content/i, /Out-File/i, /Remove-Item/i, /Move-Item/i, /Copy-Item/i,
  /writeFile/, /appendFile/, /\bgit\s+(checkout|restore|reset|stash|apply|am|cherry-pick|revert)\b/, /\bpatch\b/,
];
// Redirections that write nothing: to the null device or between streams.
const HARMLESS_REDIRECTS = /\d*>>?\s*(\/dev\/null|\$null|NUL\b)|\d*>&\d|2>&1/gi;

// ---------------------------------------------------------------------------------------------
// The judges
// ---------------------------------------------------------------------------------------------

const lf = (s) => String(s).replace(/\r\n?/g, '\n');
const lines = (s) => lf(s).split('\n');

// a is an in-order subsequence of b.
function isSubsequence(a, b) {
  let i = 0;
  for (const line of b) if (i < a.length && line === a[i]) i++;
  return i === a.length;
}

export function gateRegion(text) {
  const ls = lines(text);
  const b = ls.filter((l) => l.trim() === GATE_BEGIN).length;
  const e = ls.filter((l) => l.trim() === GATE_END).length;
  if (b !== 1 || e !== 1) return null;
  const i = ls.findIndex((l) => l.trim() === GATE_BEGIN);
  const j = ls.findIndex((l) => l.trim() === GATE_END);
  if (j < i) return null;
  return ls.slice(i, j + 1).join('\n');
}

function gateRegionChanged(oldText, newText) {
  const a = gateRegion(oldText);
  const b = gateRegion(newText);
  return a === null || b === null || a !== b;
}

// Adding an entry raises the register's Next id, so that line may change, but only its number and
// only upwards. Every other old line must survive in order, and no added line may cite an id the
// register already holds (an addition that says "E3 is lifted" lifts E3).
const NEXT_ID = /^Next id:/;
const NEXT_ID_EXACT = /^Next id: E(\d+)\s*$/;
const E_IDS = /\bE\d+\b/g;
function exclusionLifted(oldText, newText) {
  const oldLines = lines(oldText);
  const newLines = lines(newText);
  const oldNext = oldLines.filter((l) => NEXT_ID.test(l));
  const newNext = newLines.filter((l) => NEXT_ID.test(l));
  if (newNext.length > 1 || newNext.length < oldNext.length) return true;
  if (newNext.length === 1 && newNext[0] !== oldNext[0]) {
    const m = NEXT_ID_EXACT.exec(newNext[0]);
    if (!m) return true;
    const k = oldNext.length ? NEXT_ID_EXACT.exec(oldNext[0]) : null;
    if (oldNext.length && (!k || Number(m[1]) < Number(k[1]))) return true;
  }
  const keep = (l) => !NEXT_ID.test(l);
  const before = oldLines.filter(keep);
  const after = newLines.filter(keep);
  if (!isSubsequence(before, after)) return true;
  const held = new Set(before.flatMap((l) => l.match(E_IDS) || []));
  const left = new Map();
  for (const l of before) left.set(l, (left.get(l) || 0) + 1);
  for (const l of after) {
    const n = left.get(l) || 0;
    if (n > 0) { left.set(l, n - 1); continue; }
    if ((l.match(E_IDS) || []).some((id) => held.has(id))) return true;
  }
  return false;
}

// Exact wiring: a near miss (another command, an echo naming the script, a short or missing
// timeout, a missing matcher) is no wiring at all. NOVA_OWNER_CHAT_ID in settings env would choose
// whose yes counts, so it unwires the guard too.
export function keepsGuardWiring(text) {
  let s;
  try { s = JSON.parse(text); } catch { return false; }
  if (!s || typeof s !== 'object' || s.disableAllHooks) return false;
  if (s.env && typeof s.env === 'object' && Object.hasOwn(s.env, 'NOVA_OWNER_CHAT_ID')) return false;
  const pre = s.hooks && Array.isArray(s.hooks.PreToolUse) ? s.hooks.PreToolUse : [];
  return pre.some((e) => e && e.matcher === GUARD_MATCHER && Array.isArray(e.hooks)
    && e.hooks.some((h) => h && h.type === 'command' && h.command === GUARD_COMMAND
      && typeof h.timeout === 'number' && h.timeout >= GUARD_MIN_TIMEOUT));
}

// The owner's chat id in a config/nova.json text, as nova-config.mjs reads it; null when none.
function chatIdOf(text) {
  let o;
  try { o = JSON.parse(text); } catch { return null; }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  const v = typeof o.ownerTelegramChatId === 'number' ? String(o.ownerTelegramChatId)
    : typeof o.ownerTelegramChatId === 'string' ? o.ownerTelegramChatId.trim() : '';
  return /^-?\d+$/.test(v) ? v : null;
}

// The proposal as hashed: line endings and trailing whitespace normalised, nothing else.
const normalise = (s) => lines(s).map((l) => l.trimEnd()).join('\n').trimEnd();

export function gateCode(rel, content) {
  const digest = createHash('sha256').update(`${rel}\n${normalise(content)}`).digest();
  let bits = '';
  for (const byte of digest.subarray(0, 4)) bits += byte.toString(2).padStart(8, '0');
  let code = 'G-';
  for (let k = 0; k < 6; k++) code += BASE32[parseInt(bits.slice(k * 5, k * 5 + 5), 2)];
  return code;
}

// ---------------------------------------------------------------------------------------------
// Which target a call touches
// ---------------------------------------------------------------------------------------------

const fold = (p) => {
  const s = resolve(p).replace(/\\/g, '/');
  return process.platform === 'win32' ? s.toLowerCase() : s;
};

// A path as the file system resolves it: the deepest part that exists, through its real path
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

// An existing file's identity (device and inode), so a hard link or another spelling of the same
// file is the same file; null when it does not exist or the file system gives no inode.
function identity(p) {
  try {
    const s = statSync(p, { bigint: true });
    return s.ino ? `${s.dev}:${s.ino}` : null;
  } catch { return null; }
}

// On Windows, a spelling Windows rewrites before it reaches the file: a UNC or device path, a ':'
// stream, a trailing dot or space on any part, or an 8.3 short name left after the real path of
// the part that exists (one the file system expanded is harmless).
export function rewrittenPath(p, platform = process.platform) {
  if (platform !== 'win32') return false;
  const s = String(p);
  if (/^[\\/]{2}/.test(s)) return true;
  const parts = s.replace(/^[A-Za-z]:/, '').split(/[\\/]/).filter((x) => x && x !== '.' && x !== '..');
  if (parts.some((x) => /[. ]$/.test(x) || x.includes(':'))) return true;
  return /~\d/.test(realish(s));
}
const rewrittenReason = (p) => `gate-guard: ${p} is spelt in a form Windows rewrites (an 8.3 short name, a ':' stream, a trailing dot or space, or a UNC or device path), so it could name a guarded file under another name. Use the plain path.`;

function readOr(path, dflt) {
  try { return readFileSync(path, 'utf8'); } catch { return dflt; }
}

function applyEdit(text, { old_string: from, new_string: to, replace_all: all }) {
  if (typeof from !== 'string' || typeof to !== 'string' || from === '') return text;
  if (all) return text.split(from).join(to);
  const i = text.indexOf(from);
  return i < 0 ? text : text.slice(0, i) + to + text.slice(i + from.length);
}

// -> { target, oldText, newText } for a file tool on a guarded path, else null. The path and each
// guarded path are compared canonically (realish), and by identity when both exist.
function fileCall(tool, input, root, cwd) {
  if (!input || typeof input.file_path !== 'string' || !input.file_path) return null;
  const abs = isAbsolute(input.file_path) ? input.file_path : join(cwd || root, input.file_path);
  const canon = realish(abs);
  const id = identity(abs);
  const target = TARGETS.find((t) => {
    const g = join(root, t.rel);
    return realish(g) === canon || (id !== null && identity(g) === id);
  });
  if (!target) return null;
  const raw = readOr(abs, '');
  let next;
  if (tool === 'Write') next = typeof input.content === 'string' ? input.content : '';
  else if (tool === 'Edit') next = applyEdit(raw, input);
  else next = (Array.isArray(input.edits) ? input.edits : []).reduce((t, e) => applyEdit(t, e || {}), raw);
  return { target, oldText: lf(raw), newText: lf(next) };
}

// -> { target, command } for a shell command that writes to a guarded file, else null. Its content
// cannot be judged, so any such write is guarded.
function shellCall(input) {
  const cmd = input && typeof input.command === 'string' ? input.command : '';
  if (!cmd) return null;
  const lower = cmd.toLowerCase();
  const hit = SHELL_NAMES.find(([base]) => lower.includes(base.toLowerCase()));
  if (!hit) return null;
  const scrubbed = cmd.replace(HARMLESS_REDIRECTS, ' ');
  if (!WRITE_SIGNALS.some((re) => re.test(scrubbed))) return null;
  return { target: byRel(hit[1]), command: cmd };
}

// ---------------------------------------------------------------------------------------------
// The owner's yes
// ---------------------------------------------------------------------------------------------

// -> null when a fresh bare yes answers a message carrying `code`, else the reason it does not.
// The message is Nova's latest to the owner before the yes and after the owner's previous turn, on
// a channel the yes could see: a Telegram yes answers only her latest Telegram reply (the app's text
// never reaches that chat); a Claude-app yes answers her latest app text or her latest Telegram
// reply, since the owner may read Telegram and answer in the app.
async function ownerYesMissing(code, transcriptPath, now) {
  if (typeof transcriptPath !== 'string' || !existsSync(transcriptPath)) return 'no transcript';
  const turnsUrl = pathToFileURL(join(MODULE_REPO, 'state', 'hooks', 'memory-turns.mjs')).href;
  const { classifyRecord, replyTexts, ownerChatId } = await import(turnsUrl);
  const opts = { ownerChatId: ownerChatId() };
  const recs = [];
  for (const line of readFileSync(transcriptPath, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try { recs.push(JSON.parse(line)); } catch { /* a torn line is skipped; with nothing left, no yes is found */ }
  }
  let last = null;
  let prev = -1;
  recs.forEach((rec, i) => {
    if (!rec || rec.isSidechain === true) return;
    const c = classifyRecord(rec, opts);
    if (c && c.authenticated) { prev = last ? last.i : -1; last = { i, c }; }
  });
  if (!last) return 'no owner turn';
  const at = Date.parse(last.c.timestamp);
  if (!Number.isFinite(at) || now - at > YES_MAX_AGE_MS || at - now > 60000) return 'no fresh yes';
  if (!YES_RE.test(last.c.text || '')) return 'not a bare yes';
  const seen = last.c.channel === 'telegram' ? ['telegram'] : ['telegram', 'terminal'];
  const latest = {};
  for (let i = last.i - 1; i > prev && !seen.every((ch) => latest[ch]); i--) {
    const rec = recs[i];
    if (!rec || rec.type !== 'assistant') continue;
    for (const channel of seen) {
      if (latest[channel]) continue;
      const texts = replyTexts(rec, channel, opts);
      if (texts.length) latest[channel] = texts;
    }
  }
  const shown = Object.values(latest);
  if (!shown.length) return 'no message to the owner';
  return shown.some((texts) => texts.some((txt) => txt.includes(code))) ? null : 'the latest message lacks the code';
}

// ---------------------------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------------------------

function deny(reason) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  }) + '\n');
}

const doorReason = (t, code) => `gate-guard: ${t.label} is a Door. Show the owner the exact change and the code ${code}, wait for a bare "yes", then retry this exact change within 15 minutes.`;

export async function decide(payload, { root, now = Date.now(), platform = process.platform } = {}) {
  const tool = payload.tool_name;
  const input = payload.tool_input;
  let target = null;
  let proposal = null;
  if (tool === 'Edit' || tool === 'Write' || tool === 'MultiEdit') {
    const fp = input && typeof input.file_path === 'string' ? input.file_path : '';
    if (fp && rewrittenPath(isAbsolute(fp) ? fp : join(payload.cwd || root, fp), platform)) return rewrittenReason(fp);
    const f = fileCall(tool, input, root, payload.cwd);
    if (!f || !f.target.guarded(f.oldText, f.newText)) return null;
    ({ target } = f);
    proposal = f.newText;
  } else if (tool === 'Bash' || tool === 'PowerShell') {
    const cmd = input && typeof input.command === 'string' ? input.command : '';
    if (REPAIR_RE.test(cmd) && chatIdOf(readOr(join(root, 'config', 'nova.json'), '')) !== null) {
      target = REPAIR;
      proposal = cmd;
    } else if (platform === 'win32' && SHORT_NAME_RE.test(cmd)
      && WRITE_SIGNALS.some((re) => re.test(cmd.replace(HARMLESS_REDIRECTS, ' ')))) {
      return `gate-guard: this command writes and names a file by an 8.3 short name (${SHORT_NAME_RE.exec(cmd)[0]}), which could be a guarded file under another name. Use the long name.`;
    } else {
      const s = shellCall(input);
      if (!s) return null;
      ({ target } = s);
      proposal = s.command;
    }
  } else {
    return null;
  }
  if (payload.agent_id) return `gate-guard: ${target.label} is a Door; the gate is changed only in the main session, after the owner's yes.`;
  const code = gateCode(target.rel, proposal);
  try {
    const missing = await ownerYesMissing(code, payload.transcript_path, now);
    return missing === null ? null : doorReason(target, code);
  } catch {
    return doorReason(target, code);
  }
}

async function main() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  let payload;
  try { payload = JSON.parse(raw); } catch { return; }
  if (!payload || typeof payload !== 'object') return;
  const root = process.env.CLAUDE_PROJECT_DIR || MODULE_REPO;
  let reason;
  try {
    reason = await decide(payload, { root });
  } catch {
    // An error before the target is known: fail open, as for an untargeted call.
    return;
  }
  if (reason) deny(reason);
}

if (process.argv[1] && fold(process.argv[1]) === fold(fileURLToPath(import.meta.url))) {
  main().then(() => process.exit(0), () => process.exit(0));
}
