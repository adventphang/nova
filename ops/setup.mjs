#!/usr/bin/env node
// setup.mjs: the bootstrap's helper CLI (BOOTSTRAP.md runs it step by step). Each command prints one JSON line and
// exits 0 when all is well, 1 when it found a problem or refused, 2 on a usage error. It never prints a secret.
//
//   node ops/setup.mjs check [--allow-missing <tool>[,<tool>]]
//       What this machine has: { os, node, git, claude, bun, mux, timezone, repoPathLength, problems }. Each tool is
//       its version, or null when missing. A problem is a missing tool (unless allowed), Node older than 22, an
//       unsupported OS, or a repo path over 150 characters (Claude Code shortens long project names, and the memory
//       folder would then not be where Nova looks for it).
//   node ops/setup.mjs personalise --assistant <name> --owner <name> --timezone <IANA> [--off-hours HH:MM-HH:MM]
//       Fills the placeholders ({{ASSISTANT_NAME}}, {{OWNER_NAME}}, {{TIMEZONE}}, {{OFF_HOURS_START}},
//       {{OFF_HOURS_END}}, {{PROJECT_SLUG}}) in the files that carry them, and config/nova.json (keeping
//       ownerTelegramChatId). Refuses a time zone that is not the machine's: every time Nova keeps is local time.
//       Every run also points CLAUDE.md's memory imports at this checkout's project folder (relink), so a moved or
//       restored repo finds its memory; once personalised, a run with no options does only that. Asked then to change
//       the name, owner, time zone or Off-hours, it refuses: Nova edits herself.
//   node ops/setup.mjs telegram (--token-file <path> | --token-stdin) [--wait <seconds>] [--owner-id <digits>] [--replace]
//       Writes the bot token to state/telegram/.env (TELEGRAM_BOT_TOKEN, mode 0600), the plugin's state folder that the
//       launcher passes to Nova's session alone. Then pairs without the plugin: it waits up to --wait seconds (default 100)
//       for the owner to message the bot, reads the sender from getUpdates, and writes access.json in the plugin's
//       format allowing that id alone (dmPolicy allowlist) and ownerTelegramChatId in config/nova.json. --owner-id
//       skips the wait. A pairing reports the sender ({ firstName, username }) so the owner can confirm it is them.
//       No message in time is outcome no-message (exit 1, the token kept); two senders is a refusal.
//       With an owner already paired (ownerTelegramChatId set), it refuses unless --replace, and writes nothing:
//       re-pairing changes who Nova obeys, so the gate guard holds that run for the current owner's yes.
//       The token is checked for shape and never printed. NOVA_SETUP_TELEGRAM_API (loopback only) is for tests.
//   node ops/setup.mjs memory-init
//       Creates the memory store (node state/hooks/apply.mjs --init).
//   node ops/setup.mjs verify [--dry]
//       Checks the whole install: { ok, checks: [{ name, ok | skipped, detail }] }. --dry skips the checks that need
//       the live pieces (Telegram files, the service and the node it runs, the host heartbeat). Its first-run check
//       reads Claude Code's own record (.claude.json in CLAUDE_CONFIG_DIR when set, else in the home folder; read only,
//       and only this folder's entry): the trust prompt and the external-imports prompt accepted here, which the
//       launcher never answers.
//
// Node built-ins only, plus ops/platform.mjs and state/hooks/nova-config.mjs. British English in prose; American
// English in identifiers.

import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as platform from './platform.mjs';
import { readConfig } from '../state/hooks/nova-config.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..');
const CONFIG = join(REPO, 'config', 'nova.json');
const MAX_REPO_PATH = 150;
const TOKEN = /^\d{6,12}:[A-Za-z0-9_-]{30,}$/;
const HHMM = /^([01]\d|2[0-3]):[0-5]\d$/;
const PERSON = /^[\p{L}\p{N}][\p{L}\p{N} .'-]{0,59}$/u;
const TOOLS = ['git', 'claude', 'bun', 'mux'];
const STAMP_STALE_MS = 3 * 60 * 1000;

const print = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
const usage = (msg) => Object.assign(new Error(msg), { usage: true });

// ---------------------------------------------------------------------------
// check
// ---------------------------------------------------------------------------

function version(cmd, args = ['--version']) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: 20000, shell: platform.OS === 'win32' });
  if (r.status !== 0) return null;
  const lines = `${r.stdout || ''}`.trim().split(/\r?\n/).filter(Boolean);
  return lines.length ? lines[lines.length - 1].trim().slice(0, 80) : null;
}

// Bun is often installed but not yet on this shell's PATH: its installer adds ~/.bun/bin for new shells.
function bunVersion() {
  const v = version('bun');
  if (v) return v;
  const own = join(homedir(), '.bun', 'bin', platform.OS === 'win32' ? 'bun.exe' : 'bun');
  return existsSync(own) ? version(own) : null;
}

export function check(allowMissing = []) {
  const problems = [];
  const supported = platform.OS === 'win32' || platform.OS === 'linux';
  if (!supported) problems.push(`unsupported OS ${platform.OS}: Nova runs on Windows or Linux`);
  const major = Number(process.versions.node.split('.')[0]);
  if (!(major >= 22)) problems.push(`node ${process.version} is too old: Nova needs Node 22 or later`);
  const found = {
    git: version('git'),
    claude: version('claude'),
    bun: bunVersion(),
    mux: version(platform.muxBin({}), ['-V']),
  };
  for (const t of TOOLS) {
    if (!found[t] && !allowMissing.includes(t)) problems.push(`${t === 'mux' ? platform.muxBin({}) : t} is missing`);
  }
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || null;
  if (REPO.length > MAX_REPO_PATH) problems.push(`the repo path is ${REPO.length} characters; move it to a path under ${MAX_REPO_PATH}`);
  return { os: platform.OS, node: process.version, ...found, timezone, repoPathLength: REPO.length, problems };
}

// ---------------------------------------------------------------------------
// personalise
// ---------------------------------------------------------------------------

// The files that carry placeholders, repo-relative, as they exist now.
export function placeholderFiles(repo = REPO) {
  const out = [];
  const add = (rel) => { if (existsSync(join(repo, rel)) && statSync(join(repo, rel)).isFile()) out.push(rel); };
  const glob = (dir, test) => {
    let names = [];
    try { names = readdirSync(join(repo, dir)); } catch { return; }
    for (const n of names.sort()) if (test(n)) add(`${dir}/${n}`);
  };
  for (const f of ['CLAUDE.md', 'MANUAL.md', 'CONTEXT.md', '.claude/output-styles/nova.md', 'docs/agent-baseline.md', 'crons.json']) add(f);
  glob('.claude/agents', (n) => /^nova-.*\.md$/.test(n));
  glob('.claude/commands', (n) => n.endsWith('.md'));
  glob('procedures', (n) => n.endsWith('.md'));
  glob('.claude/skills/nova-ship-it', (n) => n.endsWith('.md'));
  return out;
}

// Replaces each placeholder in text; in a JSON file the value goes in as JSON string content.
export function fill(text, values, json = false) {
  let n = 0;
  const out = text.replace(/\{\{([A-Z_]+)\}\}/g, (m, key) => {
    if (!Object.prototype.hasOwnProperty.call(values, key)) return m;
    n++;
    const v = String(values[key]);
    return json ? JSON.stringify(v).slice(1, -1) : v;
  });
  return { text: out, count: n };
}

function writeAtomic(path, text) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

function readJsonFile(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

function writeConfig(patch) {
  const cur = readJsonFile(CONFIG) || { _comment: 'Owner settings, written by node ops/setup.mjs. Hand edits are fine; keep the shape.' };
  const next = { ...cur, ...patch };
  mkdirSync(dirname(CONFIG), { recursive: true });
  writeAtomic(CONFIG, `${JSON.stringify(next, null, 2)}\n`);
}

// The placeholders that carry the owner's choices. Once none is left, the choices live in the files themselves, and
// changing one is Nova's work (she edits herself), not setup's.
const CHOICES = ['ASSISTANT_NAME', 'OWNER_NAME', 'TIMEZONE', 'OFF_HOURS_START', 'OFF_HOURS_END'];
const IMPORT = /^(@~\/\.claude\/projects\/)([^/\s]+)(\/memory\/\S+\s*)$/gm;

// Points CLAUDE.md's memory imports at this checkout's project folder, so a moved or restored repo finds its memory.
function relink(slug) {
  const path = join(REPO, 'CLAUDE.md');
  let text;
  try { text = readFileSync(path, 'utf8'); } catch { return false; }
  const next = text.replace(IMPORT, (m, a, old, b) => `${a}${slug}${b}`);
  if (next === text) return false;
  writeAtomic(path, next);
  return true;
}

function personalise(opts) {
  const problems = [];
  const raw = readJsonFile(CONFIG) || {};
  const files = placeholderFiles();
  const open = files.some((rel) => CHOICES.some((k) => readFileSync(join(REPO, rel), 'utf8').includes(`{{${k}}}`)));
  const done = typeof raw.assistantName === 'string' && raw.assistantName && typeof raw.ownerName === 'string' && raw.ownerName
    && typeof raw.timezone === 'string' && raw.timezone;
  const given = ['assistant', 'owner', 'timezone', 'offHours'].filter((k) => opts[k] !== undefined);
  if (!done && open && (!opts.assistant || !opts.owner || !opts.timezone)) {
    return { exit: 2, out: { outcome: 'refused', problems: ['personalise needs --assistant, --owner and --timezone'] } };
  }
  if (opts.assistant !== undefined && (!PERSON.test(opts.assistant || '') || opts.assistant.length > 40)) problems.push('--assistant must be a plain name of up to 40 characters');
  if (opts.owner !== undefined && !PERSON.test(opts.owner || '')) problems.push('--owner must be a plain name of up to 60 characters');
  const machine = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (opts.timezone !== undefined) {
    let validZone = false;
    try { new Intl.DateTimeFormat('en-GB', { timeZone: opts.timezone }); validZone = typeof opts.timezone === 'string'; } catch { /* invalid */ }
    if (!validZone) problems.push('--timezone must be an IANA time zone name, such as Europe/London');
    else if (opts.timezone !== machine) problems.push(`--timezone ${opts.timezone} is not this machine's time zone (${machine}); set the machine's time zone first, or use ${machine}`);
  }
  let window = null;
  if (opts.offHours !== undefined) {
    const m = /^(\d\d:\d\d)-(\d\d:\d\d)$/.exec(opts.offHours || '');
    if (!m || !HHMM.test(m[1]) || !HHMM.test(m[2]) || m[1] === m[2]) problems.push('--off-hours must be HH:MM-HH:MM');
    else window = { start: m[1], end: m[2] };
  }
  if (problems.length) return { exit: 1, out: { outcome: 'refused', problems } };

  // Personalised before (the config holds the choices, or no file carries a choice placeholder): only the memory
  // link is renewed, and any choice the owner names must be the one already made.
  if (done || !open) {
    const off = raw.offHours && typeof raw.offHours === 'object' ? raw.offHours : {};
    const changed = given.filter((k) => {
      if (k === 'offHours') return done && (!window || window.start !== off.start || window.end !== off.end);
      const cur = { assistant: raw.assistantName, owner: raw.ownerName, timezone: raw.timezone }[k];
      return typeof cur === 'string' && cur !== '' && opts[k].trim() !== cur;
    });
    if (changed.length) {
      return { exit: 1, out: { outcome: 'refused', problems: [`already personalised: ${changed.map((k) => (k === 'offHours' ? '--off-hours' : `--${k}`)).join(', ')} would change it. Ask ${raw.assistantName || 'Nova'} to change it; she edits herself`] } };
    }
  }
  const start = window ? window.start : (raw.offHours && HHMM.test(raw.offHours.start) ? raw.offHours.start : '22:00');
  const end = window ? window.end : (raw.offHours && HHMM.test(raw.offHours.end) ? raw.offHours.end : '07:30');
  const slug = platform.projectSlug(platform.mainRepoDir());
  const values = {
    ASSISTANT_NAME: (opts.assistant ?? raw.assistantName ?? '').trim(),
    OWNER_NAME: (opts.owner ?? raw.ownerName ?? '').trim(),
    TIMEZONE: opts.timezone ?? raw.timezone ?? '',
    OFF_HOURS_START: start,
    OFF_HOURS_END: end,
    PROJECT_SLUG: slug,
  };
  // Fill only what has a value: a half-finished earlier run is completed with the choices it recorded.
  for (const k of Object.keys(values)) if (!values[k]) delete values[k];
  const filled = [];
  for (const rel of files) {
    const path = join(REPO, rel);
    const r = fill(readFileSync(path, 'utf8'), values, rel.endsWith('.json'));
    if (r.count) { writeAtomic(path, r.text); filled.push({ file: rel, replaced: r.count }); }
  }
  if (readJsonFile(join(REPO, 'crons.json')) === null && existsSync(join(REPO, 'crons.json'))) {
    return { exit: 1, out: { outcome: 'failed', problems: ['crons.json does not parse after personalising'] } };
  }
  const relinked = relink(slug);
  // Record each choice the config lacks; a choice it holds stays as it is (a change was refused above).
  if (!done) {
    const patch = {};
    if (values.ASSISTANT_NAME) patch.assistantName = values.ASSISTANT_NAME;
    if (values.OWNER_NAME) patch.ownerName = values.OWNER_NAME;
    if (values.TIMEZONE) patch.timezone = values.TIMEZONE;
    patch.offHours = { start, end };
    writeConfig(patch);
  }
  return { exit: 0, out: { outcome: filled.length ? 'personalised' : 'relinked', files: filled, config: 'config/nova.json', slug, relinked } };
}

// ---------------------------------------------------------------------------
// telegram
// ---------------------------------------------------------------------------

// The Bot API. NOVA_SETUP_TELEGRAM_API points it at a local stand-in for tests; only a loopback http address is taken,
// so no setting can send the token anywhere else.
const API_DEFAULT = 'https://api.telegram.org';
function apiBase(env = process.env) {
  const v = env.NOVA_SETUP_TELEGRAM_API;
  return v && /^http:\/\/(127\.0\.0\.1|localhost)(:\d{1,5})?$/.test(v) ? v : API_DEFAULT;
}

// One Bot API call. Resolves { ok, result } or { ok: false, why }; the token never appears in what it returns.
async function bot(token, method, params = {}, timeoutMs = 15000) {
  const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)])).toString();
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(`${apiBase()}/bot${token}/${method}${qs ? `?${qs}` : ''}`, { signal: ctrl.signal });
    let j = null;
    try { j = await r.json(); } catch { /* not JSON */ }
    if (r.status === 401) return { ok: false, why: 'Telegram refused the token: check it with @BotFather' };
    if (r.status === 409) return { ok: false, why: 'another poller holds this bot (a webhook, or a running session using it): stop it and run this again' };
    if (!r.ok || !j || j.ok !== true) return { ok: false, why: `Telegram answered ${r.status} to ${method}` };
    return { ok: true, result: j.result };
  } catch {
    return { ok: false, why: `Telegram could not be reached (${method})` };
  } finally { clearTimeout(t); }
}

// Waits up to waitSec for private messages to the bot and returns the one sender, so the owner pairs by messaging
// the bot. Several senders is a refusal: setup cannot tell which is the owner. The updates read are confirmed, so
// Nova does not get the pairing message as a new one.
async function pair(token, waitSec) {
  const deadline = Date.now() + waitSec * 1000;
  const senders = new Map();
  let offset = 0;
  let last = null;
  while (Date.now() < deadline && senders.size === 0) {
    const long = Math.max(1, Math.min(25, Math.floor((deadline - Date.now()) / 1000)));
    const r = await bot(token, 'getUpdates', { offset, timeout: long, allowed_updates: '["message"]' }, (long + 10) * 1000);
    if (!r.ok) return { problem: r.why };
    for (const u of Array.isArray(r.result) ? r.result : []) {
      if (Number.isInteger(u.update_id)) { offset = Math.max(offset, u.update_id + 1); last = u.update_id; }
      const m = u.message;
      if (m && m.chat && m.chat.type === 'private' && m.from && !m.from.is_bot && Number.isInteger(m.from.id)) {
        // Who wrote, so the installer can ask the owner "is this you?": the name and username Telegram shows.
        const short = (v) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 64) : null);
        senders.set(String(m.from.id), { firstName: short(m.from.first_name), username: short(m.from.username) });
      }
    }
  }
  if (last !== null) await bot(token, 'getUpdates', { offset, timeout: 0 });
  if (!senders.size) return { none: true };
  if (senders.size > 1) return { problem: `${senders.size} people messaged the bot; only the owner should. Run this again once only the owner has written` };
  const [[id, who]] = [...senders.entries()];
  return { id, ...who };
}

async function telegram(opts) {
  if (opts.ownerId !== undefined && !/^\d{1,20}$/.test(opts.ownerId)) return { exit: 1, out: { outcome: 'refused', problems: ['--owner-id must be the numeric Telegram user id'] } };
  const waitSec = opts.wait === undefined ? 100 : Number(opts.wait);
  if (!Number.isInteger(waitSec) || waitSec < 5 || waitSec > 600) return { exit: 1, out: { outcome: 'refused', problems: ['--wait must be a whole number of seconds, 5 to 600'] } };
  let token;
  try {
    token = opts.tokenStdin ? readFileSync(0, 'utf8') : readFileSync(opts.tokenFile, 'utf8');
  } catch { return { exit: 1, out: { outcome: 'refused', problems: ['the token could not be read'] } }; }
  token = token.replace(/^\uFEFF/, '').trim().replace(/^TELEGRAM_BOT_TOKEN\s*=\s*/, '').replace(/^["']|["']$/g, '');
  if (!TOKEN.test(token)) return { exit: 1, out: { outcome: 'refused', problems: ['that does not look like a bot token from @BotFather (digits, a colon, then a long key)'] } };
  // Re-pairing is the owner's guarded act: it refuses before anything is written unless asked to replace.
  const paired = (readJsonFile(CONFIG) || {}).ownerTelegramChatId;
  if (!opts.replace && paired !== null && paired !== undefined && String(paired) !== '') {
    return { exit: 1, out: { outcome: 'refused', problems: ['an owner is already paired; to pair another chat, run this again with --replace (Nova needs the current owner\'s yes first)'] } };
  }
  // Her own folder, never another session's: the launcher passes this one to her session alone.
  const dir = platform.telegramStateDir({});
  mkdirSync(dir, { recursive: true });
  const envFile = join(dir, '.env');
  const tmp = `${envFile}.${process.pid}.tmp`;
  writeFileSync(tmp, `TELEGRAM_BOT_TOKEN=${token}\n`, { mode: 0o600 });
  renameSync(tmp, envFile);
  try { chmodSync(envFile, 0o600); } catch { /* Windows keeps its own access list */ }
  const stateDir = 'state/telegram';

  let botName = null;
  let sender = null;
  let id = opts.ownerId;
  if (id === undefined) {
    const me = await bot(token, 'getMe');
    if (!me.ok) return { exit: 1, out: { outcome: 'failed', stateDir, problems: [me.why] } };
    botName = me.result && typeof me.result.username === 'string' ? `@${me.result.username}` : null;
    const p = await pair(token, waitSec);
    if (p.problem) return { exit: 1, out: { outcome: 'failed', bot: botName, stateDir, problems: [p.problem] } };
    if (p.none) return { exit: 1, out: { outcome: 'no-message', bot: botName, stateDir, problems: [`no message reached ${botName || 'the bot'} within ${waitSec} s: the owner sends it any message, then this runs again`] } };
    id = p.id;
    sender = { firstName: p.firstName, username: p.username ? `@${p.username}` : null };
  }
  // The plugin's own access format (dmPolicy, allowFrom, groups, pending), allowing the owner and no one else.
  writeAtomic(join(dir, 'access.json'), `${JSON.stringify({ dmPolicy: 'allowlist', allowFrom: [id], groups: {}, pending: {} }, null, 2)}\n`);
  writeConfig({ ownerTelegramChatId: id });
  return { exit: 0, out: { outcome: 'telegram-ready', ...(botName ? { bot: botName } : {}), stateDir, env: '.env', access: 'access.json', dmPolicy: 'allowlist', ownerTelegramChatId: id, ...(sender ? { sender } : {}) } };
}

// ---------------------------------------------------------------------------
// memory-init
// ---------------------------------------------------------------------------

function memoryInit() {
  const r = spawnSync(process.execPath, [join(REPO, 'state', 'hooks', 'apply.mjs'), '--init'], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  const line = `${r.stdout || ''}`.trim().split(/\r?\n/).filter(Boolean).pop() || '';
  const ok = r.status === 0;
  return { exit: ok ? 0 : 1, out: { outcome: ok ? 'memory-ready' : 'failed', store: platform.memoryStoreFor(platform.mainRepoDir()), line: line.slice(0, 300), ...(ok ? {} : { problems: [`${`${r.stderr || ''}`.trim().split(/\r?\n/).pop() || 'apply.mjs --init failed'}`.slice(0, 300)] }) } };
}

// ---------------------------------------------------------------------------
// verify
// ---------------------------------------------------------------------------

// Whether Claude Code has recorded both of its first-run prompts accepted for this folder. Only this folder's entry is
// read, and only its two flags; nothing from the file is printed.
function firstRun(repo) {
  const file = join(process.env.CLAUDE_CONFIG_DIR || homedir(), '.claude.json');
  const ask = 'start claude in this folder once, then accept the trust prompt and allow the external imports';
  const j = readJsonFile(file);
  if (!j || typeof j.projects !== 'object' || !j.projects) return { ok: false, detail: `no Claude Code record readable: ${ask}` };
  const want = platform.normDir(repo);
  const entries = Object.entries(j.projects).filter(([k, v]) => platform.normDir(k) === want && v && typeof v === 'object').map(([, v]) => v);
  if (!entries.length) return { ok: false, detail: `Claude Code has no record of this folder: ${ask}` };
  const trust = entries.some((e) => e.hasTrustDialogAccepted === true);
  const imports = entries.some((e) => e.hasClaudeMdExternalIncludesApproved === true);
  if (trust && imports) return { ok: true, detail: 'this folder is trusted and its external imports are allowed' };
  const lacking = [trust ? null : 'the trust prompt', imports ? null : 'the external imports prompt'].filter(Boolean).join(' and ');
  return { ok: false, detail: `${lacking} not yet accepted here: ${ask}` };
}

function verify({ dry }) {
  const checks = [];
  const add = (name, ok, detail = '') => checks.push({ name, ok: !!ok, detail });
  const skip = (name, detail) => checks.push({ name, skipped: true, detail });
  const repo = platform.mainRepoDir();
  const slug = platform.projectSlug(repo);

  const left = placeholderFiles().filter((rel) => /\{\{[A-Z_]+\}\}/.test(readFileSync(join(REPO, rel), 'utf8')));
  add('placeholders', !left.length, left.length ? `still carry placeholders: ${left.slice(0, 5).join(', ')}` : 'none left');

  const cfg = readConfig(REPO);
  const missing = ['assistantName', 'ownerName', 'timezone'].filter((k) => !cfg[k]);
  add('config', !missing.length, missing.length ? `config/nova.json lacks ${missing.join(', ')}` : 'config/nova.json complete');

  const store = platform.memoryStoreFor(repo);
  const storeOk = existsSync(join(store, '.git')) && existsSync(join(store, 'MEMORY.md')) && existsSync(join(store, 'RULINGS.md'));
  add('memory-store', storeOk, storeOk ? 'a git repo with MEMORY.md and RULINGS.md' : 'run node ops/setup.mjs memory-init');

  let claudeMd = '';
  try { claudeMd = readFileSync(join(REPO, 'CLAUDE.md'), 'utf8'); } catch { /* checked below */ }
  const imports = [...claudeMd.matchAll(/^@~\/\.claude\/projects\/([^/\s]+)\/memory\/(\S+)\s*$/gm)];
  const badImports = imports.filter((m) => m[1] !== slug || !existsSync(join(homedir(), '.claude', 'projects', m[1], 'memory', m[2])));
  add('claude-imports', imports.length > 0 && !badImports.length,
    !imports.length ? 'CLAUDE.md has no memory imports' : badImports.length ? `unresolved: ${badImports.map((m) => m[2]).join(', ')}` : `${imports.length} memory imports resolve`);

  const tdir = platform.transcriptDirFor(repo);
  add('transcript-dir', existsSync(tdir), existsSync(tdir) ? 'Claude Code has run in this folder' : 'Claude Code has not yet run in this folder (start claude here once)');

  const fr = firstRun(repo);
  add('first-run', fr.ok, fr.detail);

  let settings = null;
  try { settings = JSON.parse(readFileSync(join(REPO, '.claude', 'settings.json'), 'utf8')); } catch { /* reported */ }
  if (!settings) add('settings', false, '.claude/settings.json does not parse');
  else {
    const scripts = new Set();
    for (const groups of Object.values(settings.hooks || {})) {
      for (const g of Array.isArray(groups) ? groups : []) {
        for (const h of Array.isArray(g.hooks) ? g.hooks : []) {
          for (const m of String(h.command || '').matchAll(/\$CLAUDE_PROJECT_DIR\/([^"\s]+)/g)) scripts.add(m[1]);
        }
      }
    }
    const absent = [...scripts].filter((s) => !existsSync(join(REPO, s)));
    add('settings', !absent.length, absent.length ? `hook scripts missing: ${absent.join(', ')}` : `${scripts.size} hook scripts present`);
  }

  if (dry) {
    skip('telegram', 'skipped in --dry');
    skip('service', 'skipped in --dry');
    skip('service-node', 'skipped in --dry');
    skip('heartbeat', 'skipped in --dry');
  } else {
    const dir = platform.telegramStateDir({});
    let envOk = false;
    try { envOk = /^\s*TELEGRAM_BOT_TOKEN\s*=\s*\S+/m.test(readFileSync(join(dir, '.env'), 'utf8')); } catch { /* absent */ }
    const access = readJsonFile(join(dir, 'access.json'));
    const id = cfg.ownerTelegramChatId;
    // The owner and no one else: allowlist only, their id alone, no group, nothing pending.
    const only = !!id && !!access && access.dmPolicy === 'allowlist' && Array.isArray(access.allowFrom)
      && access.allowFrom.length === 1 && String(access.allowFrom[0]) === String(id)
      && (access.groups === undefined || (access.groups && typeof access.groups === 'object' && !Object.keys(access.groups).length))
      && (access.pending === undefined || (access.pending && typeof access.pending === 'object' && !Object.keys(access.pending).length));
    add('telegram', envOk && only, !envOk ? 'no bot token in state/telegram/.env (node ops/setup.mjs telegram)' : !id ? 'config/nova.json has no ownerTelegramChatId' : !only ? 'state/telegram/access.json does not allow the owner alone' : 'token in place; the allowlist holds the owner alone');

    const st = spawnSync(process.execPath, [join(HERE, 'service.mjs'), 'status'], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
    let s = null;
    try { s = JSON.parse(`${st.stdout || ''}`.trim().split(/\r?\n/).pop()); } catch { /* reported */ }
    add('service', !!s && s.installed && s.running, !s ? 'service status could not be read' : !s.installed ? 'not installed (node ops/service.mjs install)' : !s.running ? 'installed but not running' : 'installed and running');
    // The service names node by its full path, frozen at install: a Node upgrade or removal leaves it pointing at
    // nothing, and the host never starts again.
    const nodeOk = !!s && typeof s.node === 'string' && existsSync(s.node);
    add('service-node', nodeOk, !s || !s.installed ? 'no service to check' : !s.node ? 'the service names no node' : !nodeOk ? `the service runs ${s.node}, which is gone: run node ops/service.mjs install again` : `runs ${s.node}`);

    const beat = readJsonFile(join(REPO, 'state', 'host', 'host.json'));
    const age = beat && Number.isFinite(beat.beatAt) ? Date.now() - beat.beatAt : null;
    add('heartbeat', age !== null && age >= -60000 && age < STAMP_STALE_MS && beat.dry !== true,
      age === null ? 'no host heartbeat yet' : beat.dry === true ? 'the running host is a dry run' : age >= STAMP_STALE_MS ? `last beat ${Math.round(age / 1000)} s ago` : 'fresh');
  }
  const ok = checks.every((c) => c.skipped || c.ok);
  return { exit: ok ? 0 : 1, out: { ok, checks } };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

export function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const flags = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith('--')) throw usage(`unexpected ${a}`);
    const key = a.slice(2);
    if (['token-stdin', 'dry', 'replace'].includes(key)) flags[key] = true;
    else {
      if (i + 1 >= rest.length) throw usage(`${a} needs a value`);
      flags[key] = rest[++i];
    }
  }
  const allowed = {
    check: ['allow-missing'],
    personalise: ['assistant', 'owner', 'timezone', 'off-hours'],
    telegram: ['owner-id', 'token-file', 'token-stdin', 'wait', 'replace'],
    'memory-init': [],
    verify: ['dry'],
  };
  if (!allowed[cmd]) throw usage('usage: node ops/setup.mjs check|personalise|telegram|memory-init|verify');
  for (const k of Object.keys(flags)) if (!allowed[cmd].includes(k)) throw usage(`--${k} is not an option of ${cmd}`);
  if (cmd === 'telegram' && (!flags['token-file'] === !flags['token-stdin'])) throw usage('telegram needs one of --token-file or --token-stdin');
  return { cmd, flags };
}

async function main() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); } catch (e) { print({ outcome: 'refused', problems: [e.message] }); return e.usage ? 2 : 1; }
  const f = args.flags;
  let r;
  if (args.cmd === 'check') {
    const allow = (f['allow-missing'] || '').split(',').map((s) => s.trim()).filter(Boolean)
      .map((t) => (t === 'tmux' || t === 'psmux' ? 'mux' : t));
    const out = check(allow);
    r = { exit: out.problems.length ? 1 : 0, out };
  } else if (args.cmd === 'personalise') r = personalise({ assistant: f.assistant, owner: f.owner, timezone: f.timezone, offHours: f['off-hours'] });
  else if (args.cmd === 'telegram') r = await telegram({ ownerId: f['owner-id'], tokenFile: f['token-file'], tokenStdin: !!f['token-stdin'], wait: f.wait, replace: !!f.replace });
  else if (args.cmd === 'memory-init') r = memoryInit();
  else r = verify({ dry: !!f.dry });
  print(r.out);
  return r.exit;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(await main());
