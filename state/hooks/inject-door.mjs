#!/usr/bin/env node
// inject-door.mjs — memory push before a Door and after compaction (formats §10).
// Two thin adapters over inject.mjs's one injection core (same ranker, caps, framing and events
// log). Each keeps its own dedupe rule (formats §10.2). They live in their own entry so the
// per-message and file-read pushes can grow inject.mjs without touching them.
//
// ENTRIES
//   PreToolUse (Door matcher)  Before a Door. PreToolUse context lands next to the tool result,
//                     after the tool has run, so this informs at the step BEFORE the Door (a
//                     Gmail draft, a Calendar draft) and on the Door call itself (a send,
//                     `gh pr create`, `git push`), which helps Nova's next action. It ranks the notes against the draft text and its
//                     recipients, read from `tool_input` (a Bash or PowerShell Door from its
//                     command line, plus the body file the command names). People are
//                     `kind: people` notes, ranked like any other. INFORM ONLY: it never denies, never asks,
//                     never returns a permission decision and never exits 2, so the tool always
//                     proceeds. It keeps its own dedupe, apart from the per-message one: a note
//                     surfaces once per distinct draft (its normalised text and recipients), so
//                     the rehearsal and the real Send of the same draft share one push, a changed
//                     draft surfaces the note again, and a note the per-message push already
//                     showed still surfaces here. Door pushes don't count as seen for the
//                     per-message dedupe. Keys older than 24 hours are pruned. It fires inside
//                     subagents too, deduped per subagent, because a procedure's sends often
//                     run there.
//   SessionStart "compact"  After a compaction. Re-injects the notes saved since the session
//                     started, newest first, at most 10 and 3,000 characters, ignoring the
//                     dedupe. The session start is the first timestamp in `transcript_path`,
//                     read from the head of the file, so a lagging tail doesn't matter. "Saved"
//                     is a `save` row in state/memory-events.jsonl at or after that instant, or
//                     a note `updated` on a later day than the start (in case the log lost a row).
//                     With `--reinject-core` on the hook command (formats §10.1, off by
//                     default) core (MEMORY.md, up to the end of its open commitments) follows.
//
// Wiring (.claude/settings.json): one PreToolUse element whose matcher is DOOR_MATCHER below, and
// one SessionStart element with matcher "compact". Each is its own array element.
//
// Never blocks: it prints `{"hookSpecificOutput":{"hookEventName","additionalContext"}}` or
// nothing, and always exits 0. Any failure prints nothing.
//
// Env (formats §1.2, resolved by memory-env.mjs): NOVA_STORE, NOVA_STATE_DIR, NOVA_REPO_DIR,
// NOVA_NOW. Node built-ins only.
//
// British English in prose and comments; American English in identifiers.

import { readFileSync, openSync, closeSync, readSync, fstatSync, lstatSync, realpathSync } from 'node:fs';
import { join, resolve, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';

import {
  pushListed, loadNotes, sessionOf, sessionStart, savesSince, STORE, STATE_DIR, DEDUPE_CEILING_MS, MAX_ENTRIES, MAX_CHARS, QUERY_CHARS,
} from './inject.mjs';
import { FRAME_HEADER } from './memory-notes.mjs';
import { rankNotes, isTrivial } from './memory-rank.mjs';
import { CORE_MAX_TOKENS } from './memory-core.mjs';
import { memoryEnv, localDate } from './memory-env.mjs';
import { isObject, readJson, writeJson } from './memory-io.mjs';

const IS_ENTRYPOINT = !!process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

const ENV = memoryEnv();
const REPO_DIR = ENV.repoDir;
const now = () => ENV.now();
// The Door check's own dedupe (formats §10.2): session -> { "<slug>:<draft key>": ISO time }.
const DOOR_RECENT_FILE = join(STATE_DIR, '.memory-door-recent.json');

// formats §10.2: after compaction, at most 10 notes and 3,000 characters.
export const COMPACT_MAX_ENTRIES = 10;
export const COMPACT_MAX_CHARS = 3000;
// Core's own budget is CORE_MAX_TOKENS tokens of ceil(chars / 4) (§8).
const CORE_MAX_CHARS = CORE_MAX_TOKENS * 4;
const COMPACT_HEADER = 'Notes you saved earlier in this session, again after the compaction:';
const CORE_HEADER = 'Your memory core (MEMORY.md), again after the compaction:';
// How much of a draft file a command names is read. Only the first 2,000 characters are ranked.
const DRAFT_FILE_BYTES = 16 * 1024;
const DRAFT_FILE_MAX = 1024 * 1024;

// ---------------------------------------------------------------------------
// Which tool calls are a Door, or the step before one
// ---------------------------------------------------------------------------

// The settings matcher (.claude/settings.json copies it verbatim; settings.test.mjs checks they
// agree). A regex (it holds `^`, `(` and `$`), so it is anchored here. The code checks the tool
// again, so a wider matcher costs a process, never a stray push. A connector Nova adds later
// that writes outward joins this list.
export const DOOR_MATCHER = '^(Bash|PowerShell'
  + '|mcp__claude_ai_Gmail__(send_message|create_draft|update_draft|reply|forward)'
  + '|mcp__claude_ai_Google_Calendar__(create_event|update_event|respond_to_event))$';

const MCP_DOOR = new RegExp(DOOR_MATCHER.replace('^(Bash|PowerShell|', '^('));
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);

// Bash and PowerShell Doors, by the script or CLI a command segment runs. `text` and `recipients`
// name the parameters (case-insensitive, leading dashes dropped) whose values are ranked; `files`
// name parameters whose value is a draft file to read, as plain text or JSON.
// A Door script Nova builds later (a send helper, say) joins this list with `script: '<name>'`.
const SHELL_DOORS = [
  { // Pull requests and issues: a Post.
    cli: 'gh', verbs: ['pr create', 'pr comment', 'pr edit', 'pr review', 'issue create', 'issue comment', 'issue edit'],
    recipients: ['reviewer', 'assignee', 'r', 'a'], text: ['title', 'body', 't', 'b'], files: { 'body-file': 'text', f: 'text' },
  },
  { // A push to a remote: a Post when the remote is shared, so the notes about it surface.
    cli: 'git', verbs: ['push'], recipients: [], text: [], files: {},
  },
];

// ---------------------------------------------------------------------------
// Draft text from tool_input
// ---------------------------------------------------------------------------

function stripHtml(s) {
  return String(s)
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'");
}

const RECIPIENT_KEY = /^(?:to|cc|bcc|attendees?|recipients?|assignees?|reviewers?|emails?|participants?)$/i;
const SKIP_KEY = /^(?:attachments?|id|ids)$|(?:Id|Ids|_id|_ids)$/;

// The text of an MCP Door's input: recipients first, then every other string leaf. Ids and
// attachments are skipped.
function inputText(input) {
  const recipients = [];
  const text = [];
  const walk = (v, key, inRecipients, depth) => {
    if (depth > 8 || v === null || v === undefined) return;
    if (typeof v === 'string') { (inRecipients ? recipients : text).push(/html/i.test(key || '') ? stripHtml(v) : v); return; }
    if (Array.isArray(v)) { for (const x of v) walk(x, key, inRecipients, depth + 1); return; }
    if (!isObject(v)) return;
    for (const [k, x] of Object.entries(v)) {
      if (SKIP_KEY.test(k)) continue;
      walk(x, k, inRecipients || RECIPIENT_KEY.test(k), depth + 1);
    }
  };
  walk(input, '', false, 0);
  return [...recipients, ...text].join('\n');
}

// A command line as segments of words. Quotes group words (single quotes literally, double
// quotes with backslash or backtick escapes); `;`, `&&`, `||`, `|` and newlines end a segment.
// Lenient on purpose: it serves ranking, never a decision.
function segments(command) {
  const out = [];
  let words = [];
  let word = null;
  const push = () => { if (word !== null) { words.push(word); word = null; } };
  const end = () => { push(); if (words.length) out.push(words); words = []; };
  const s = String(command || '');
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "'") {
      const j = s.indexOf("'", i + 1);
      const stop = j === -1 ? s.length : j;
      word = (word || '') + s.slice(i + 1, stop);
      i = stop;
    } else if (c === '"') {
      let buf = '';
      let j = i + 1;
      for (; j < s.length && s[j] !== '"'; j++) {
        if ((s[j] === '\\' || s[j] === '`') && j + 1 < s.length && '"\\`$'.includes(s[j + 1])) { buf += s[j + 1]; j++; } else buf += s[j];
      }
      word = (word || '') + buf;
      i = j;
    } else if (c === '\n' || c === ';') {
      end();
    } else if (c === '&' || c === '|') {
      if (s[i + 1] === c) i++;
      end();
    } else if (/\s/.test(c)) {
      push();
    } else {
      word = (word || '') + c;
    }
  }
  end();
  return out;
}

const baseName = (w) => String(w).split(/[\\/]/).pop().toLowerCase();

// Parameters after a script: name (dashes dropped, lower case) -> values. A value runs up to the
// next word that starts with a dash; `-Name:value` and `--name=value` carry it inline.
function params(words) {
  const out = {};
  let name = null;
  for (const w of words) {
    const m = /^--?([A-Za-z][A-Za-z0-9-]*)(?:[:=]([\s\S]*))?$/.exec(w);
    if (m) {
      name = m[1].toLowerCase();
      out[name] = out[name] || [];
      if (m[2] !== undefined && m[2] !== '') out[name].push(m[2]);
      continue;
    }
    if (name) out[name].push(w);
  }
  return out;
}

// A draft file a command names, read only when it is a plain file of modest size, outside the
// places that hold secrets. What it holds is ranked, never printed.
function draftFile(path, cwd) {
  try {
    const home = homedir();
    const full = resolve(isAbsolute(path) ? path : join(cwd || REPO_DIR, path));
    const st = lstatSync(full);
    if (!st.isFile() || st.size > DRAFT_FILE_MAX) return '';
    const real = realpathSync(full).replace(/\\/g, '/').toLowerCase();
    const under = (root) => real.startsWith(`${resolve(root).replace(/\\/g, '/').toLowerCase()}/`);
    const fenced = [join(REPO_DIR, 'state', 'secrets'), join(home, '.ssh'), join(home, '.claude')];
    if (fenced.some(under) || /(^|\/)\.env[^/]*$/.test(real)) return '';
    const fd = openSync(full, 'r');
    try {
      const buf = Buffer.alloc(Math.min(DRAFT_FILE_BYTES, st.size));
      readSync(fd, buf, 0, buf.length, 0);
      return buf.toString('utf8');
    } finally { closeSync(fd); }
  } catch { return ''; }
}

function fileText(raw, kind) {
  if (kind !== 'json') return raw;
  try { return inputText(JSON.parse(raw)); } catch { return stripHtml(raw); }
}

// The draft text and recipients of a shell Door, or null when no segment of the command is one.
function shellText(command, cwd) {
  const found = [];
  for (const words of segments(command)) {
    for (const door of SHELL_DOORS) {
      let at = -1;
      if (door.script) at = words.findIndex((w) => baseName(w) === door.script);
      else at = words.findIndex((w) => baseName(w) === door.cli || baseName(w) === `${door.cli}.exe`);
      if (at === -1) continue;
      let rest = words.slice(at + 1);
      if (door.verbs) {
        const n = door.verbs[0].split(' ').length;
        const verb = rest.slice(0, n).join(' ').toLowerCase();
        if (!door.verbs.includes(verb)) continue;
        rest = rest.slice(n);
      }
      const p = params(rest);
      const flat = Object.fromEntries(Object.entries(p).map(([k, v]) => [k, v.join(' ')]));
      if (door.when && !door.when(flat)) continue;
      const pick = (names) => names.flatMap((k) => p[k] || []);
      const parts = [...pick(door.recipients), ...pick(door.text)];
      for (const [k, kind] of Object.entries(door.files)) {
        for (const f of p[k] || []) parts.push(fileText(draftFile(f, cwd), kind));
      }
      found.push(parts.filter(Boolean).join('\n'));
    }
  }
  return found.length ? found.join('\n') : null;
}

// The text a Door call is ranked against, or null when the call is not a Door.
export function doorText(input) {
  const tool = typeof input.tool_name === 'string' ? input.tool_name : '';
  const ti = isObject(input.tool_input) ? input.tool_input : {};
  if (SHELL_TOOLS.has(tool)) return typeof ti.command === 'string' ? shellText(ti.command, input.cwd) : null;
  if (!MCP_DOOR.test(tool)) return null;
  return inputText(ti);
}

// ---------------------------------------------------------------------------
// After compaction
// ---------------------------------------------------------------------------

// The session's start is inject.mjs `sessionStart`: the first record timestamp at the head of the
// transcript, else the file's creation time, else the dedupe ceiling. The per-message push reads
// the same instant for the rulings sheet's resident check.

function coreText() {
  try {
    const raw = readFileSync(join(STORE, 'MEMORY.md'), 'utf8').replace(/\r\n/g, '\n');
    const core = raw.trim().slice(0, CORE_MAX_CHARS);
    return core ? `${CORE_HEADER}\n${core}` : '';
  } catch { return ''; }
}

function onCompact(input, args) {
  if (input.source !== 'compact') return null;
  const t = now();
  const start = sessionStart(input.transcript_path, t);
  const startDate = localDate(new Date(start));
  const saved = savesSince(start);
  const notes = loadNotes(localDate(t))
    .filter((n) => saved.has(n.slug) || (n.updated && n.updated > startDate) || (n.created && n.created > startDate))
    .sort((a, b) => ((saved.get(b.slug) || 0) - (saved.get(a.slug) || 0))
      || String(b.updated || '').localeCompare(String(a.updated || ''))
      || (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));
  const suffix = args.includes('--reinject-core') ? coreText() : '';
  const out = pushListed(notes, {
    session: sessionOf(input), entry: 'compact', transcriptPath: input.transcript_path,
    header: COMPACT_HEADER, maxEntries: COMPACT_MAX_ENTRIES, maxChars: COMPACT_MAX_CHARS, suffix,
  });
  return out ? out.context : null;
}

// ---------------------------------------------------------------------------
// Entries
// ---------------------------------------------------------------------------

// One draft, whatever the call: its text and recipients, folded and with whitespace collapsed.
export function draftKey(text) {
  const norm = String(text || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
  return createHash('sha256').update(norm).digest('hex').slice(0, 16);
}

// Drops keys older than the ceiling, and sessions left with none.
function pruneDoor(state, t) {
  for (const [s, keys] of Object.entries(state)) {
    if (!isObject(keys)) { delete state[s]; continue; }
    for (const [k, at] of Object.entries(keys)) {
      const ms = Date.parse(at);
      if (!Number.isFinite(ms) || t.getTime() - ms >= DEDUPE_CEILING_MS) delete keys[k];
    }
    if (!Object.keys(keys).length) delete state[s];
  }
  return state;
}

function onDoor(input) {
  const text = doorText(input);
  if (!text) return null;
  const query = text.slice(0, QUERY_CHARS);
  if (isTrivial(query)) return null;
  const t = now();
  const notes = loadNotes(localDate(t));
  const ranked = rankNotes(notes, query);
  if (!ranked.length) return null;

  const agent = input.agent_id !== undefined && input.agent_id !== null ? String(input.agent_id) : null;
  const session = agent ? `${sessionOf(input)}/${agent}` : sessionOf(input);
  const key = draftKey(text);
  const state = pruneDoor(readJson(DOOR_RECENT_FILE), t);
  const seen = isObject(state[session]) ? state[session] : {};
  const fresh = ranked.filter((r) => !Object.hasOwn(seen, `${r.slug}:${key}`)).map((r) => r.note);
  const out = pushListed(fresh, {
    session, entry: 'door', header: FRAME_HEADER, maxEntries: MAX_ENTRIES, maxChars: MAX_CHARS, record: false,
  });
  if (!out) return null;
  for (const slug of out.slugs) seen[`${slug}:${key}`] = t.toISOString();
  state[session] = seen;
  writeJson(DOOR_RECENT_FILE, state);
  return out.context;
}

function main(args) {
  let input;
  try { input = JSON.parse(readFileSync(0, 'utf8')); } catch { return; }
  if (!isObject(input)) return;
  const event = input.hook_event_name;
  let context = null;
  if (event === 'PreToolUse') context = onDoor(input);
  else if (event === 'SessionStart' && (input.agent_id === undefined || input.agent_id === null)) context = onCompact(input, args);
  if (!context) return;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: context } }));
}

if (IS_ENTRYPOINT) {
  try { main(process.argv.slice(2)); } catch { /* a push must never fail a tool call */ }
  process.exitCode = 0;
}
