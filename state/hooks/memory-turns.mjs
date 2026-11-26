// memory-turns.mjs — the one transcript turn classifier (formats §4).
//
// Capture, quote anchoring, the push hooks, the missed-save detector and the gate guard all
// decide "did the owner say this?" here, so each treats the owner's turns the same way.
// Node built-ins only, plus nova-config.mjs for the owner's chat id; a library with no entry
// point.
//
// FAIL CLOSED. A record is the owner's only when it matches one of the two authenticated shapes
// exactly: Telegram from the owner's chat id, or the owner's prompt in the Claude app (channel
// `terminal`). Every other shape, including one this file has never seen, is not the owner.
// With no owner chat id configured, no Telegram turn is the owner's.
//
// A line typed into Nova's terminal is never the owner's. Anything in her session can type into
// her tmux or psmux pane, and a typed record cannot say who typed it, attached or not. The Claude
// app's prompt reaches her over Remote Control as a human-origin record with
// `promptSource: "queued"` and `queueSkipSlashCommands: true`, a shape no keystroke in her pane
// writes (appPrompt). The limit of this proof: forging that shape takes a call to the Remote
// Control service with the owner's credentials, from her own shell. Her Directive forbids that
// deliberate misuse; a line a prompt injection types into her pane, the forgery this guards
// against, cannot make it.
//
// CONTRACT
//   classifyRecord(rec, opts) -> null | { kind, authenticated, channel, text, queued, pasteShaped,
//                                         uuid, sessionId, timestamp }
//     null for a record that carries no turn (assistant, system, queue-operation, most
//     attachments). A turn rides a `type:"user"` record or a `queued_command` attachment.
//     kind     telegram | terminal | cron | task-notification | peer | stop-hook | skill
//              | compact | hook-context | tool-result | other
//     channel  the authenticated channel (telegram | terminal), else null; `terminal` is the
//              owner's Claude app prompt, whose replies are her text as the app shows it
//     text     for an authenticated turn, the owner's words only (ownerWords); otherwise the
//              record's raw text, which is never the owner's
//     queued   true when the turn arrived as a queued_command attachment
//     unattested  true only on an 'other' turn that met every terminal check but the app's
//              shape: a line typed into her terminal
//     opts.ownerChatId  overrides the owner's Telegram chat id (default: ownerChatId() from
//              nova-config: NOVA_OWNER_CHAT_ID, else config/nova.json)
//   peerMessageText(prompt) -> string | null      the text of a message from another session
//     (a `<cross-session-message>` from another local session, or `<teammate-message>`
//     envelopes), only when the whole prompt is that shape: the harness's lead line, the
//     envelopes, the harness's closing note. Only the envelopes' inner text is returned, for the
//     push hook to rank. It is never the owner's and never an order
//   livePromptTurn(prompt) -> as classifyRecord   the push hook's reading of a live prompt
//     (UserPromptSubmit carries no origin): every terminal check but the app's shape. It grants
//     no authority, so it is for a push (data) only, never for a ruling or an order
//   isOwnerTurn(rec) -> boolean                    one of the owner's authenticated turns
//   ownerWords(inner, channel) -> { text, pasteShaped }   strips outside text (§4 "The owner's words")
//   replyTexts(assistantRec, channel, opts) -> [string]    what the owner saw of one assistant record
//   rounds(records, opts) -> [{ turn, replies }]   the owner's turns with Nova's replies (§11.1);
//     records is any iterable, so a large transcript can be streamed. A cron turn or a line
//     typed into her terminal closes the owner's round: her reply to it is not what they saw
//   ownerChatId(env)                               re-exported from nova-config.mjs
//
//   toolKind(name, input, roots) -> 'inside' | 'subagent' | 'external'   the one list of external
//     reads (§3.4); a subagent's report is judged by its own transcript. insideTool is the
//     same answer as a boolean. roots { repoDir, storeDir, home, tmp, helpers? }
//
// British English in prose/comments; American English in identifiers.

import { homedir, tmpdir } from 'node:os';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { moduleRepoDir, ownerChatId } from './nova-config.mjs';

const AUTHENTICATED_CHANNELS = Object.freeze(['telegram', 'terminal']);

// The tools whose `text` input reaches the owner. Assistant `text` blocks never reach their chat.
const REPLY_TOOLS = Object.freeze({
  telegram: 'mcp__plugin_telegram_telegram__reply',
});

const TELEGRAM_SERVER = 'plugin:telegram:telegram';
const TELEGRAM_SOURCES = new Set(['plugin:telegram:telegram', 'telegram']);

// The owner's chat id for this call: opts.ownerChatId (tests), else nova-config. Null when none is
// configured, and then no Telegram turn or reply is the owner's.
function ownerChat(opts) {
  if (opts && typeof opts.ownerChatId === 'string' && opts.ownerChatId) return opts.ownerChatId;
  return ownerChatId() || null;
}

// The terminal contract's forbidden leads (formats §4), matched after leading whitespace.
const NOT_TERMINAL_LEADS = Object.freeze([
  '<channel', '<task-notification', '<cross-session-message', '<teammate-message', '<agent-message', '[Subagent hand-back]',
  'Another Claude session', '<system-reminder', '<local-command-', '<command-', 'Stop hook feedback',
  'This session is being continued', 'Base directory for this skill', '[nova-job:', '[nova-oneshot:',
  '[nova-internal:', '[nova-followup:', 'One-off reminder', 'One-off check',
]);

const CRON_LEADS = Object.freeze(['[nova-job:', '[nova-oneshot:', '[nova-internal:', '[nova-followup:', 'One-off reminder', 'One-off check']);
const NOTIFICATION_LEADS = Object.freeze(['<task-notification']);
const PEER_LEADS = Object.freeze(['<cross-session-message', '<teammate-message', '<agent-message', 'Another Claude session', '[Subagent hand-back]']);

// A message from another session, as the harness delivers it: `Another Claude session sent a
// message:` and a newline, one
// `<cross-session-message from="…" …>` envelope, then a blank line and a note that opens `This
// came from another Claude session`; or the envelope alone, as a queued delivery. A team agent's
// prompt holds one or more `<teammate-message …>` envelopes. Any other text around them, a
// mixture of the two, or a tag inside one, is a shape not known here: fail closed.
const PEER_LEAD_LINE = /^Another Claude session sent a message:[ \t]*\r?\n/;
const PEER_TRAILER = /\r?\n\s*This came from another Claude session\b[\s\S]*$/;
// The open tag's attributes may quote a '>' (a teammate `summary`), so a quoted value is skipped
// whole.
const PEER_ENVELOPE_RE = /<(cross-session-message|teammate-message)\b(?:[^>"]|"[^"]*")*>([\s\S]*?)<\/\1>/g;
const PEER_TAG = /<\/?(?:cross-session-message|teammate-message|channel)\b/i;

function peerMessageText(prompt) {
  if (typeof prompt !== 'string') return null;
  let text = prompt.trim();
  const led = PEER_LEAD_LINE.test(text);
  text = text.replace(PEER_LEAD_LINE, '');
  if (led) text = text.replace(PEER_TRAILER, '');
  text = text.trim();
  if (!text.startsWith('<')) return null;
  const inner = [];
  let kind = null;
  const rest = text.replace(PEER_ENVELOPE_RE, (whole, tag, body) => {
    kind = kind || tag;
    if (tag !== kind || PEER_TAG.test(body)) inner.push(null);
    else inner.push(body.trim());
    return '';
  });
  if (!inner.length || rest.trim() !== '' || inner.includes(null)) return null;
  if (led && (kind !== 'cross-session-message' || inner.length !== 1)) return null;
  const words = inner.filter(Boolean).join('\n');
  return words || null;
}

const startsWithAny = (text, leads) => leads.some((l) => text.startsWith(l));
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// ---------------------------------------------------------------------------
// The channel envelope: `<channel source="…" chat_id="…" …>TEXT</channel>`, the whole record.
// ---------------------------------------------------------------------------

const ENVELOPE_RE = /^<channel\b([^>]*)>([\s\S]*)<\/channel>$/;

// Returns { source, chatId, inner } when the whole text is exactly one envelope, else null.
function parseEnvelope(text) {
  const m = ENVELOPE_RE.exec(String(text).trim());
  if (!m) return null;
  const attrs = m[1];
  const inner = m[2];
  // A second envelope, or a stray tag, is a shape we do not know: fail closed.
  if (/<\/?channel\b/i.test(inner)) return null;
  const source = /\bsource="([^"]*)"/.exec(attrs);
  const chat = /\bchat_id="([^"]*)"/.exec(attrs);
  return { source: source ? source[1].toLowerCase() : null, chatId: chat ? chat[1] : null, inner: inner.trim() };
}

// ---------------------------------------------------------------------------
// The owner's words: outside text removed (formats §4).
// ---------------------------------------------------------------------------

const FENCE_RE = /```[\s\S]*?(?:```|$)/g;
const HEADER_LINE_RE = /^\s*(?:from|to|subject|sent|cc|bcc):/i;
const QUOTE_LINE_RE = /^\s*>/;

// `channel` is kept in the signature for callers; every channel strips the same outside text.
function ownerWords(inner, channel) {
  const text = String(inner === null || inner === undefined ? '' : inner).replace(/\r\n?/g, '\n');
  let pasteShaped = false;
  const unfenced = text.replace(FENCE_RE, '');
  if (unfenced !== text) pasteShaped = true;
  const lines = unfenced.split('\n');
  const header = lines.findIndex((l) => HEADER_LINE_RE.test(l));
  const kept = header >= 0 ? lines.slice(0, header) : lines;
  if (header >= 0) pasteShaped = true;
  const unquoted = kept.filter((l) => !QUOTE_LINE_RE.test(l));
  if (unquoted.length !== kept.length) pasteShaped = true;
  const out = unquoted.join('\n').replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
  return { text: out, pasteShaped };
}

// ---------------------------------------------------------------------------
// classifyRecord
// ---------------------------------------------------------------------------

function turnResult(kind, form, text, extra = {}) {
  return {
    kind,
    authenticated: false,
    channel: null,
    text: typeof text === 'string' ? text : '',
    queued: form.queued,
    pasteShaped: false,
    uuid: typeof form.rec.uuid === 'string' ? form.rec.uuid : null,
    sessionId: typeof form.rec.sessionId === 'string' ? form.rec.sessionId : null,
    timestamp: typeof form.rec.timestamp === 'string' ? form.rec.timestamp : null,
    ...extra,
  };
}

// The two record forms that carry a turn, normalised. Null for anything else.
function recordForm(rec) {
  if (!isObject(rec)) return null;
  if (rec.type === 'user') {
    const content = isObject(rec.message) ? rec.message.content : undefined;
    let text = null;
    let toolResult = false;
    let isString = false;
    if (typeof content === 'string') { text = content; isString = true; }
    else if (Array.isArray(content)) {
      toolResult = content.some((b) => isObject(b) && b.type === 'tool_result');
      text = content.filter((b) => isObject(b) && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
    }
    return {
      rec, queued: false, origin: rec.origin, text, isString, toolResult,
      injected: rec.sourceToolUseID !== undefined && rec.sourceToolUseID !== null,
    };
  }
  if (rec.type === 'attachment' && isObject(rec.attachment)) {
    const a = rec.attachment;
    if (typeof a.type === 'string' && a.type.startsWith('hook')) return { rec, queued: false, hookContext: true };
    if (a.type !== 'queued_command') return null;
    const isString = typeof a.prompt === 'string';
    return {
      rec, queued: true, origin: a.origin, text: isString ? a.prompt : null, isString, toolResult: false,
      injected: (rec.sourceToolUseID !== undefined && rec.sourceToolUseID !== null)
        || (a.sourceToolUseID !== undefined && a.sourceToolUseID !== null),
    };
  }
  return null;
}

// Flags that rule a record out of every authenticated shape, whatever its kind.
function disqualified(form) {
  const r = form.rec;
  return r.isSidechain === true || form.injected || r.isCompactSummary === true || !form.isString;
}

// A Telegram turn: authenticated only for one clean envelope from the owner's chat.
function channelTurn(kind, form, opts) {
  const text = form.text || '';
  const result = turnResult(kind, form, text);
  if (disqualified(form)) return result;
  // A queued message is the owner's only when its origin says which channel carried it.
  if (form.queued && !isObject(form.origin)) return result;
  const env = parseEnvelope(text);
  if (!env) return result;
  if (!TELEGRAM_SOURCES.has(env.source)) return result;
  const owner = ownerChat(opts);
  if (owner === null || env.chatId === null || env.chatId !== owner) return result;
  const words = ownerWords(env.inner, kind);
  return { ...result, authenticated: true, channel: kind, text: words.text, pasteShaped: words.pasteShaped };
}

// The owner's prompt in the Claude app, as Remote Control delivers it. A line typed into her
// pane is `promptSource: "typed"`, or `"queued"` without the flag when she was busy.
function appPrompt(r) {
  return r.promptSource === 'queued' && r.queueSkipSlashCommands === true;
}

// The terminal contract (formats §4): every condition must hold. A line led by a host or
// scheduled tag on a human-origin record is the host typing into her pane (the launcher's wake,
// the wake's typed fallback): a cron turn, which closes the owner's round. `live` is the push
// hook's reading of a prompt with no record behind it (livePromptTurn), never classifyRecord's.
function terminalTurn(form, live = false) {
  const r = form.rec;
  const text = form.text || '';
  if (startsWithAny(text.trimStart(), CRON_LEADS)) return turnResult('cron', form, text);
  const fail = turnResult('other', form, text);
  if (form.queued) return fail;
  if (r.promptSource !== undefined && r.promptSource !== 'typed' && r.promptSource !== 'queued') return fail;
  if (r.isMeta === true || disqualified(form) || form.toolResult) return fail;
  if (startsWithAny(text.trimStart(), NOT_TERMINAL_LEADS)) return fail;
  // Typed into her terminal: not the owner's, and marked, so it closes their round as a cron
  // turn does.
  if (!live && !appPrompt(r)) return { ...fail, unattested: true };
  const words = ownerWords(text, 'terminal');
  return { ...turnResult('terminal', form, text), authenticated: true, channel: 'terminal', text: words.text, pasteShaped: words.pasteShaped };
}

function livePromptTurn(prompt) {
  if (typeof prompt !== 'string') return null;
  return terminalTurn(recordForm({ type: 'user', message: { role: 'user', content: prompt }, origin: { kind: 'human' } }), true);
}

function classifyRecord(rec, opts = {}) {
  const form = recordForm(rec);
  if (!form) return null;
  if (form.hookContext) return turnResult('hook-context', form, '');
  const text = typeof form.text === 'string' ? form.text : '';
  if (form.toolResult) return turnResult('tool-result', form, '');

  // An origin decides the kind, whatever the text says.
  if (form.origin !== undefined && form.origin !== null) {
    const o = form.origin;
    if (!isObject(o)) return turnResult('other', form, text);
    if (o.kind === 'channel') {
      if (o.server === TELEGRAM_SERVER) return channelTurn('telegram', form, opts);
      return turnResult('other', form, text);
    }
    if (o.kind === 'task-notification') return turnResult('task-notification', form, text);
    if (o.kind === 'peer') return turnResult('peer', form, text);
    if (o.kind === 'human') return terminalTurn(form);
    return turnResult('other', form, text);
  }

  // No origin: the record's flags, then an envelope at the very start, then the leading text.
  if (form.injected) return turnResult('skill', form, text);
  if (rec.isCompactSummary === true) return turnResult('compact', form, text);
  const lead = text.trimStart();
  if (lead.startsWith('<channel')) {
    const env = parseEnvelope(text);
    if (env && TELEGRAM_SOURCES.has(env.source)) return channelTurn('telegram', form, opts);
    return turnResult('other', form, text);
  }
  if (startsWithAny(lead, CRON_LEADS) || rec.turnOrigin === 'scheduled') return turnResult('cron', form, text);
  if (startsWithAny(lead, NOTIFICATION_LEADS)) return turnResult('task-notification', form, text);
  if (startsWithAny(lead, PEER_LEADS)) return turnResult('peer', form, text);
  if (lead.startsWith('Stop hook feedback')) return turnResult('stop-hook', form, text);
  if (lead.startsWith('Base directory for this skill')) return turnResult('skill', form, text);
  if (lead.startsWith('This session is being continued')) return turnResult('compact', form, text);
  return turnResult('other', form, text);
}

// ---------------------------------------------------------------------------
// Nova's reply, and rounds.
// ---------------------------------------------------------------------------

// What the owner saw of one assistant record, for a turn on `channel`. A Telegram turn sees the
// reply tool's `text` when sent to the owner's chat; a terminal turn sees her text.
function replyTexts(rec, channel, opts = {}) {
  return replyBlocks(rec, channel, opts).map((b) => b.text);
}

function replyBlocks(rec, channel, opts = {}) {
  if (!isObject(rec) || rec.type !== 'assistant' || rec.isSidechain === true) return [];
  const content = isObject(rec.message) ? rec.message.content : null;
  if (!Array.isArray(content)) return [];
  const out = [];
  content.forEach((b, i) => {
    if (!isObject(b)) return;
    if (channel === 'terminal') {
      if (b.type === 'text' && typeof b.text === 'string' && b.text.trim()) out.push({ key: `${rec.uuid}:${i}`, text: b.text.trim() });
      return;
    }
    if (channel !== 'telegram') return;
    if (b.type !== 'tool_use' || !isObject(b.input) || typeof b.input.text !== 'string' || !b.input.text.trim()) return;
    const key = typeof b.id === 'string' ? b.id : `${rec.uuid}:${i}`;
    if (b.name === REPLY_TOOLS.telegram) {
      const owner = ownerChat(opts);
      if (owner !== null && String(b.input.chat_id) === owner) out.push({ key, text: b.input.text.trim() });
    }
  });
  return out;
}

// The owner's authenticated turns, each with Nova's replies up to their next turn. A cron prompt
// ends the reply too: what she says in a scheduled run answers the job, not the owner.
function rounds(records, opts = {}) {
  const out = [];
  let cur = null;
  for (const rec of records) {
    if (!isObject(rec) || rec.isSidechain === true) continue;
    if (rec.type === 'assistant') {
      if (!cur) continue;
      for (const b of replyBlocks(rec, cur.turn.channel, opts)) {
        if (cur.seen.has(b.key)) continue;
        cur.seen.add(b.key);
        cur.replies.push(b.text);
      }
      continue;
    }
    const t = classifyRecord(rec, opts);
    if (!t) continue;
    if (t.authenticated) {
      cur = { turn: t, replies: [], seen: new Set() };
      out.push(cur);
    } else if (t.kind === 'cron' || t.unattested === true) {
      cur = null;
    }
  }
  return out.map(({ turn, replies }) => ({ turn, replies }));
}

// ---------------------------------------------------------------------------
// External reads (formats §3.4). Untrusted content in Nova's context means third-party content
// she read: mail, web pages, documents, meeting transcripts and other third-party MCP reads.
// Reading her own files (her repo and state, the memory store, her transcripts and scratchpad)
// and running local tools is not. This one list decides, through `toolKind`.
// Pure string work, apart from reading the home and temp folders' names and the outside-readers
// list.
// ---------------------------------------------------------------------------

// Tools that read a third party by design. Every MCP tool does too, except Nova's own
// Telegram tools.
const EXTERNAL_TOOLS = Object.freeze(new Set([
  'WebFetch', 'WebSearch', 'ReadMcpResource', 'ReadMcpResourceTool', 'ListMcpResources', 'ListMcpResourcesTool',
]));
const OWN_MCP_PREFIXES = Object.freeze(['mcp__plugin_telegram_telegram__']);

// The tools that start a subagent. Its report is judged by its own transcript, never by the call.
const SUBAGENT_TOOLS = Object.freeze(new Set(['Agent', 'Task']));

// Shell programs that fetch from a third party: the network, GitHub, Azure, other machines.
const FETCHER_PROGRAMS = Object.freeze(new Set([
  'curl', 'wget', 'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm', 'gh', 'az',
  'ssh', 'scp',
]));

// Nova's helpers under `procedures/` that bring third-party content back (mail, a web page, a
// colleague's message): their output is someone else's words. The owner's install lists them in
// `config/outside-readers.json` (`{ "helpers": ["name.mjs", "sub/name.mjs"] }`, each a path
// relative to `procedures/`); Nova adds a helper there when she builds one. A missing or invalid
// file is an empty list. A helper that only sends, signs in or prints a status is left out.
// `roots.helpers` (an array) stands in for the file in tests.
const HELPERS_FILE = join(moduleRepoDir(), 'config', 'outside-readers.json');
let fileHelpers = null;

function readHelpers() {
  if (fileHelpers) return fileHelpers;
  let list = [];
  try {
    const parsed = JSON.parse(readFileSync(HELPERS_FILE, 'utf8'));
    if (parsed && Array.isArray(parsed.helpers)) list = parsed.helpers;
  } catch { /* missing or invalid: none */ }
  fileHelpers = helperSet(list);
  return fileHelpers;
}

function helperSet(list) {
  return Object.freeze(new Set(list.filter((h) => typeof h === 'string' && h.trim())
    .map((h) => h.trim().replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase())));
}

const fetcherHelpers = (roots) => (roots && Array.isArray(roots.helpers) ? helperSet(roots.helpers) : readHelpers());

const INTERPRETERS = new Set(['node', 'pwsh', 'powershell', 'python', 'python3', 'py', 'bash', 'sh', 'deno', 'bun', 'tsx']);
const INLINE_FLAGS = /^-(?:e|p|c|eval|print|command|encodedcommand|ec)$/i;
const CHANGE_DIR = new Set(['cd', 'pushd', 'set-location']);
const SHELL_KEYWORDS = new Set(['do', 'then', 'else', 'elif', 'time', '!', '{', '}', 'done', 'fi', 'if', 'while', 'until', '&']);

// A path as a comparable string: forward slashes, `~` as the home folder, `.` and `..` resolved;
// on Windows also a Git Bash `/c/` drive spelled `c:/`, and case-folded, as the file system
// folds it. Null for a path this cannot know: empty, or holding a shell variable.
const WINDOWS = process.platform === 'win32';
function comparablePath(p, base, home) {
  let s = String(p === null || p === undefined ? '' : p).trim().replace(/\\/g, '/');
  if (!s || /[$`]/.test(s)) return null;
  if (s === '~' || s.startsWith('~/')) s = `${String(home || '').replace(/\\/g, '/')}${s.slice(1)}`;
  if (WINDOWS) s = s.replace(/^\/([a-zA-Z])(\/|$)/, '$1:/');
  const absolute = /^[a-zA-Z]:\//.test(s) || s.startsWith('/');
  if (!absolute) s = `${String(base || '').replace(/\\/g, '/').replace(/\/+$/, '')}/${s}`;
  const out = [];
  for (const part of s.split('/')) {
    if (part === '.' || part === '') { if (out.length === 0) out.push(''); continue; }
    if (part === '..') { if (out.length > 1) out.pop(); continue; }
    out.push(part);
  }
  const joined = out.join('/').replace(/\/+$/, '');
  return WINDOWS ? joined.toLowerCase() : joined;
}

const under = (p, root) => !!p && !!root && (p === root || p.startsWith(`${root}/`));

// Nova's own files: her repo (state included), the memory store, everything under
// `~/.claude` (her transcripts, the agents' drop-box), the temp folder (her scratchpad) and a
// dotfile in the home folder. A file anywhere else, such as a download, is a document.
function ownPath(p, roots = {}, base = roots.repoDir) {
  const home = roots.home || homedir();
  const path = comparablePath(p, base, home);
  if (!path) return false;
  const homeDir = comparablePath(home, '', home);
  const own = [roots.repoDir, roots.storeDir, `${home}/.claude`, roots.tmp || tmpdir()]
    .filter(Boolean).map((r) => comparablePath(r, '', home));
  if (own.some((r) => under(path, r))) return true;
  return !!homeDir && path.startsWith(`${homeDir}/.`) && !path.slice(homeDir.length + 1).includes('/');
}

// Is `script` one of the fetching helpers? Matched on its path under `procedures/`.
function fetcherScript(script, base, roots) {
  const p = comparablePath(script, base, roots.home || homedir());
  if (!p) return false;
  const i = p.lastIndexOf('/procedures/');
  return i >= 0 && fetcherHelpers(roots).has(p.slice(i + '/procedures/'.length).toLowerCase());
}

// Inline code that names a fetcher, or a URL, fetches.
function inlineFetches(code, roots = {}) {
  const c = String(code || '').toLowerCase();
  if (/\bfetch\s*\(|https?:\/\//.test(c)) return true;
  for (const h of fetcherHelpers(roots)) if (c.includes(h.split('/').pop())) return true;
  for (const prog of FETCHER_PROGRAMS) if (new RegExp(`(^|[^\\w-])${prog}(\\.exe)?\\s`).test(c)) return true;
  return false;
}

// The command's lines with every heredoc body taken out (a body is data fed to the command, not
// a command); null when a heredoc never ends.
function withoutHeredocs(command) {
  const lines = String(command || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    out.push(lines[i]);
    const m = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(lines[i]);
    if (!m) continue;
    const end = lines.findIndex((l, j) => j > i && l.trim() === m[2]);
    if (end < 0) return null;
    i = end;
  }
  return out.join('\n');
}

// Words and operators, quotes removed. `$(` and backticks open a command of their own, so they
// split like `;`. A substitution inside double quotes is not followed: null.
function shellTokens(text) {
  const tokens = [];
  let cur = null;
  const push = () => { if (cur !== null) tokens.push({ word: cur }); cur = null; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "'") {
      const j = text.indexOf("'", i + 1);
      if (j < 0) return null;
      cur = (cur || '') + text.slice(i + 1, j);
      i = j;
    } else if (c === '"') {
      let j = i + 1;
      let s = '';
      for (; j < text.length && text[j] !== '"'; j++) {
        if (text[j] === '\\' && j + 1 < text.length) { s += text[++j]; continue; }
        if (text[j] === '`' || (text[j] === '$' && text[j + 1] === '(')) return null;
        s += text[j];
      }
      if (j >= text.length) return null;
      cur = (cur || '') + s;
      i = j;
    } else if (/\s/.test(c) && c !== '\n') {
      push();
    } else if (c === '\n' || c === ';' || c === '|' || c === '&' || c === '`' || c === ')' || c === '(') {
      if (c === '&' && cur !== null && /^\d?>$/.test(cur)) { cur += c; continue; } // `2>&1`
      push();
      tokens.push({ op: c });
    } else if (c === '$' && text[i + 1] === '(') {
      push();
      tokens.push({ op: '$(' });
      i++;
    } else {
      cur = (cur || '') + c;
    }
  }
  push();
  return tokens;
}

// Does a shell command run a named fetcher? A command this parser can't follow is judged on its
// raw text instead.
function fetcherCommand(command, roots = {}) {
  const text = withoutHeredocs(command);
  const tokens = text === null ? null : shellTokens(text);
  if (!tokens) return inlineFetches(command, roots);
  let base = roots.repoDir;
  const segments = [[]];
  for (const t of tokens) {
    if (t.op) { if (segments[segments.length - 1].length) segments.push([]); continue; }
    segments[segments.length - 1].push(t.word);
  }
  for (const seg of segments) {
    const words = seg.filter((w) => !/^\d?[<>]/.test(w));
    while (words.length && (SHELL_KEYWORDS.has(words[0]) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]))) words.shift();
    if (!words.length || words[0] === 'for') continue;
    const program = words[0].replace(/\\/g, '/').split('/').pop().toLowerCase().replace(/\.exe$/, '');
    const args = words.slice(1);
    if (FETCHER_PROGRAMS.has(program)) return true;
    if (fetcherScript(words[0], base, roots)) return true;
    if (CHANGE_DIR.has(program)) {
      const target = args.find((a) => !a.startsWith('-'));
      base = target ? (comparablePath(target, base, roots.home || homedir()) || '\u0000') : roots.home || homedir();
      continue;
    }
    if (INTERPRETERS.has(program)) {
      const inline = args.findIndex((a) => INLINE_FLAGS.test(a));
      if (inline >= 0) { if (inlineFetches(args.slice(inline + 1).join(' '), roots)) return true; continue; }
      const fileFlag = args.findIndex((a) => /^-file$/i.test(a));
      const script = fileFlag >= 0 ? args[fileFlag + 1] : args.find((a) => !a.startsWith('-'));
      if (script && fetcherScript(script, base, roots)) return true;
    }
  }
  return false;
}

// toolKind(name, input, roots) -> 'inside' | 'subagent' | 'external'.
// roots: { repoDir, storeDir, home, tmp, helpers? }.
function toolKind(name, input, roots = {}) {
  if (typeof name !== 'string') return 'external';
  if (SUBAGENT_TOOLS.has(name)) return 'subagent';
  const i = isObject(input) ? input : {};
  if (name === 'Bash' || name === 'PowerShell') return fetcherCommand(i.command, roots) ? 'external' : 'inside';
  if (name === 'Read' || name === 'NotebookRead') return ownPath(i.file_path || i.notebook_path, roots) ? 'inside' : 'external';
  if (OWN_MCP_PREFIXES.some((p) => name.startsWith(p))) return 'inside';
  return name.startsWith('mcp__') || EXTERNAL_TOOLS.has(name) ? 'external' : 'inside';
}

// Is this record one of the owner's own authenticated turns (Telegram from the owner's chat, or the
// Claude app; either record form)? The classifier decides, fail closed: an unknown shape is not
// the owner's.
function isOwnerTurn(rec) {
  const t = classifyRecord(rec);
  return !!t && t.authenticated === true;
}

// insideTool(name, input, roots) -> true when the call reads nothing from a third party.
function insideTool(name, input, roots = {}) {
  return toolKind(name, input, roots) === 'inside';
}

export {
  classifyRecord, livePromptTurn, peerMessageText, isOwnerTurn, ownerWords, replyTexts, rounds, ownerChatId, insideTool, toolKind,
  AUTHENTICATED_CHANNELS, REPLY_TOOLS,
};
