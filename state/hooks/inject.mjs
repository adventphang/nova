#!/usr/bin/env node
// inject.mjs — memory push: relevant notes arrive with each incoming message (formats §10).
// Every push hook runs this one file and switches on `hook_event_name`. The two Door-side entries
// (before a Door, after compaction) live in inject-door.mjs, which imports this core: `pushListed`
// takes notes already chosen and skips this file's dedupe check, because both entries keep their
// own (§10.2).
//
// ENTRIES
//   UserPromptSubmit   the primary entry, wired in .claude/settings.json. Ranks the prompt.
//   PostToolUse Read   the file-read entry, wired, adapter in inject-read.mjs. No ranking: the
//                      notes whose `applies_to` covers the file read. Serves subagents too.
//   PreToolUse ""      a fallback, built and tested but not wired: the prompt entry serves every
//                      turn it can see. PreToolUse context lands next to the tool result, so it serves
//                      each turn once, on the turn's first tool call: it reads the latest turn
//                      from `transcript_path`, compares it with the session's stamp in
//                      `state/.memory-turn-stamp.json`, and injects only for a turn not yet served.
//                      To wire it, add to "PreToolUse" in .claude/settings.json:
//                        { "matcher": "", "hooks": [ { "type": "command", "timeout": 5,
//                          "command": "node \"$CLAUDE_PROJECT_DIR/state/hooks/inject.mjs\"" } ] }
// The entries are thin adapters: each turns its event into a turn's text (or, for a file read, a
// choice of notes), and one injection core ranks, filters, frames, records and logs.
//
// WHAT GETS A PUSH. The owner's authenticated turns, classified by memory-turns.mjs (Telegram from
// the owner's chat id, the owner's Claude app prompt; promptTurn says why a typed line counts here
// too), and scheduled prompts: cron firings that open with `[nova-job:<name>]`, one-shots that
// open with `[nova-oneshot:<name>]`, and "One-off reminder" or "One-off check" prompts, all
// trusted scheduler text. Only notes are injected, never the prompt.
// A message from another session (a `<cross-session-message>` from another local session, or
// `<teammate-message>` envelopes; memory-turns.mjs peerMessageText) gets a smaller push of its
// own, at most PEER_MAX_ENTRIES notes, ranked on the envelopes' text alone: Nova acts on a
// peer's report, and that is when a note she holds must reach her. Its
// candidates include the rulings sheet, resident or not, because salience at that moment is the
// point. The peer's text is only a query: it is never injected, and it is never the owner's.
// Nothing else: task notifications, subagent hand-backs, harness text, internal and follow-up
// prompts, and any shape the classifier doesn't know get nothing. A prompt may carry several
// channel envelopes; they are ranked together only when every one is the owner's.
//
// THE RULING CUE. On the owner's authenticated turns (not crons, not peers), their words are checked
// against memory-cues.mjs before anything else, the trivial check included, and a match puts one
// line first: save the standing ruling now, or treat the message as a repeat and fix the note
// that failed. It is logged as its own `cue` event, never as an `inject`, so push counts stay
// clean.
//
// THE RULINGS SHEET IS RESIDENT. The Directive imports RULINGS.md beside MEMORY.md, and the
// harness reads both at session start and again at each compaction (memory-core.mjs). So the
// per-message entries skip a sheet note only when the copy the session loaded already holds the
// exact line the sheet renders for it now. The load is the session's last instructions load: its
// start (the transcript's first timestamp), or its latest compaction (the boundary record's
// timestamp). The loaded copy is the RULINGS.md blob of the memory repo's last commit before that
// instant (`git log --before`, then `git show`), cached per session by load. So a ruling changed
// since the load, one newly listed (a note above it left a full sheet), and every ruling of a
// session that started before the sheet existed are pushed until a load that holds them. With no
// transcript to date the load, no commit before it, or any git error, nothing is skipped. The
// peer, Door and file-read entries keep the sheet's notes.
// A hook firing inside a subagent (`agent_id` set) gets nothing, except a file read: procedures
// are usually run by subagents, so a read there is served, with dedupe of its own.
//
// WHAT IS PUSHED. Active notes only, never `episodic/`, never `MEMORY.md`, never a note listed in core
// (it is already loaded), and never a commitment past its `valid_until`. The ranker is
// memory-rank.mjs; a trivial message, or a note under its threshold, injects nothing. People are
// `kind: people` notes, ranked like any other. At most 3 entries and 1,500 characters, framed by
// memory-notes.mjs `frame()` (§10.3).
//
// DEDUPE BY COMPACTION. A note pushed in a session is still in Nova's context until a compaction,
// so it isn't pushed again in that session until a compaction has happened since (or 24 hours
// have passed, a ceiling so a missed signal can't hold a note back for ever). Compaction is read
// from the transcript: a `"subtype":"compact_boundary"` system record after the byte offset the
// transcript had reached when the note was pushed. Each run scans only the bytes added since the
// last run (`state/.memory-inject-recent.json`, pruned on each write). Each push is logged by slug
// to `state/memory-events.jsonl` (§13), with no text.
//
// THE NIGHTLY WATCH. The prompt entry also runs memory-status.mjs `watchNightly` once a local
// day, after 06:00, for every prompt it sees: a nightly job that never ran has no step of its own
// to say so, so this one puts `Memory | health AMBER|RED — nightly job hasn't run since <date>`
// in the digest (formats §12.8). It reads the status log and a stamp, and fails silent.
//
// NEVER BLOCKS. It prints `{"hookSpecificOutput":{"hookEventName","additionalContext"}}` or
// nothing, always exits 0, never returns a permission decision and never exits 2. Any failure
// prints nothing. Settings give it a short timeout, so a slow run costs one push, never a turn.
//
// Env (formats §1.2, resolved by memory-env.mjs): NOVA_STORE, NOVA_STATE_DIR, NOVA_NOW,
// NOVA_OWNER_CHAT_ID (fixtures only). Node built-ins only.
//
// British English in prose and comments; American English in identifiers.

import { readFileSync, mkdirSync, openSync, closeSync, readSync, fstatSync, statSync, unlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

import { classifyRecord, livePromptTurn, peerMessageText } from './memory-turns.mjs';
import { frame, frameNotes, FRAME_HEADER, isIsoDate, readStore } from './memory-notes.mjs';
import { memoryEnv, localDate } from './memory-env.mjs';
import { isObject, readJson, writeJson, logEvent as writeEvent, EVENTS_FILE as EVENTS_NAME } from './memory-io.mjs';
import { rankNotes, isTrivial } from './memory-rank.mjs';
import { onRead } from './inject-read.mjs';
import { coreSlugs, rulingsLines, RULINGS_FILE } from './memory-core.mjs';
import { cueClasses, CUE_LINES } from './memory-cues.mjs';
import { watchNightly } from './memory-status.mjs';

const IS_ENTRYPOINT = !!process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const ENV = memoryEnv();
export const STORE = ENV.store;
export const STATE_DIR = ENV.stateDir;
const RECENT_FILE = join(STATE_DIR, '.memory-inject-recent.json');
const STAMP_FILE = join(STATE_DIR, '.memory-turn-stamp.json');
const STAMP_LOCK = `${STAMP_FILE}.lock`;

// formats §10.2.
export const MAX_ENTRIES = 3;
export const MAX_CHARS = 1500;
// A peer message's push: fewer notes.
export const PEER_MAX_ENTRIES = 2;
// The ceiling on compaction dedupe: a note is pushed again after this, compaction or not.
export const DEDUPE_CEILING_MS = 24 * 60 * 60 * 1000;
// A compaction boundary as Claude Code writes it. Inside a tool result the quotes are escaped,
// so text that merely mentions it never matches.
const COMPACT_MARK = Buffer.from('"subtype":"compact_boundary"');
// Only the head of a long prompt is ranked: a cron prompt can run to 12k characters, and its
// purpose is in its opening lines.
export const QUERY_CHARS = 2000;
// A turn stamp older than this is pruned; sessions run about two days.
const STAMP_KEEP_MS = 3 * 24 * 60 * 60 * 1000;
// A stamp lock older than this was left by a dead run and is taken over.
const STALE_LOCK_MS = 10 * 1000;
// The transcript is read from its tail, in growing windows, up to this much.
const TAIL_WINDOWS = [256 * 1024, 1024 * 1024, 4 * 1024 * 1024, 16 * 1024 * 1024];

// Scheduled prompts that get a push. The tag is dropped before ranking; a One-off lead is kept.
const SCHEDULED_TAG = /^\[nova-(?:job|oneshot):[a-z0-9][a-z0-9-]*\]/;
const SCHEDULED_LEAD = /^One-off (?:reminder|check)\b/;

function scheduledText(text) {
  const lead = String(text || '').trimStart();
  if (SCHEDULED_TAG.test(lead)) return lead.replace(SCHEDULED_TAG, '');
  if (SCHEDULED_LEAD.test(lead)) return lead;
  return null;
}
// Records inside a turn, not the start of one.
const MID_TURN_KINDS = new Set(['tool-result', 'hook-context', 'skill', 'compact']);

export const now = () => ENV.now();

// ---------------------------------------------------------------------------
// Turns: which text, if any, gets a push
// ---------------------------------------------------------------------------

// A prompt made only of channel envelopes, each of them the owner's. Null when any one isn't.
function envelopesTurn(text) {
  const re = /<channel\b[^>]*>[\s\S]*?<\/channel>/g;
  const pieces = String(text).match(re);
  if (!pieces || String(text).replace(re, '').trim() !== '') return null;
  const words = [];
  let source = null;
  for (const piece of pieces) {
    const t = classifyRecord({ type: 'user', message: { role: 'user', content: piece } });
    if (!t || !t.authenticated) return null;
    source = source || t.channel;
    if (t.text) words.push(t.text);
  }
  return { text: words.join('\n'), source };
}

// The primary entry's reading of a prompt. UserPromptSubmit carries no `origin`, so the leading
// text decides by the §4 checks: an envelope for Telegram, a scheduled lead for a cron, and no
// non-human lead for the terminal. The hook cannot tell the owner's Claude app prompt from a line
// typed into her pane, so both get a push: a push is data and grants no authority.
export function promptTurn(prompt) {
  if (typeof prompt !== 'string' || !prompt.trim()) return null;
  const lead = prompt.trimStart();
  const scheduled = scheduledText(lead);
  if (scheduled !== null) return { text: scheduled, source: 'cron' };
  if (lead.startsWith('<channel')) return envelopesTurn(lead);
  const t = livePromptTurn(prompt);
  return t && t.authenticated ? { text: t.text, source: t.channel } : null;
}

// The raw text of a plain channel record, for a prompt holding several envelopes. Null for any
// record the classifier rules out of every authenticated shape.
function channelText(rec) {
  if (rec.isSidechain === true || rec.isCompactSummary === true) return null;
  if (rec.sourceToolUseID !== undefined && rec.sourceToolUseID !== null) return null;
  if (rec.type === 'user' && isObject(rec.message) && typeof rec.message.content === 'string') return rec.message.content;
  if (rec.type === 'attachment' && isObject(rec.attachment) && isObject(rec.attachment.origin)
    && typeof rec.attachment.prompt === 'string'
    && (rec.attachment.sourceToolUseID === undefined || rec.attachment.sourceToolUseID === null)) return rec.attachment.prompt;
  return null;
}

// The tail of a transcript, as lines, newest last. The first line of a partial window is dropped.
function* tailWindows(path) {
  let fd;
  try { fd = openSync(path, 'r'); } catch { return; }
  try {
    const size = fstatSync(fd).size;
    for (const want of TAIL_WINDOWS) {
      const len = Math.min(want, size);
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, size - len);
      const lines = buf.toString('utf8').split('\n');
      if (len < size) lines.shift();
      yield lines;
      if (len >= size) return;
    }
  } finally { closeSync(fd); }
}

// The latest record that starts a turn, with its classification. Records inside a turn (tool
// results, hook context, skill bodies) are passed over; the first turn found decides.
function latestTurn(path) {
  for (const lines of tailWindows(path)) {
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (!line) continue;
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      if (!isObject(rec) || rec.isSidechain === true) continue;
      const turn = classifyRecord(rec);
      if (!turn || MID_TURN_KINDS.has(turn.kind)) continue;
      if (turn.kind === 'other' && rec.isMeta === true) continue;
      return { rec, turn };
    }
  }
  return null;
}

// The fallback's reading of the transcript: the latest turn, when it gets a push.
function transcriptTurn(path) {
  if (typeof path !== 'string' || !path) return null;
  const found = latestTurn(path);
  if (!found) return null;
  const { rec, turn } = found;
  const id = typeof rec.uuid === 'string' && rec.uuid ? rec.uuid : null;
  if (!id) return null;
  if (turn.authenticated) return { id, text: turn.text, source: turn.channel };
  if (turn.kind === 'cron') {
    const scheduled = scheduledText(turn.text);
    if (scheduled !== null) return { id, text: scheduled, source: 'cron' };
  }
  if (turn.kind === 'telegram') {
    const raw = channelText(rec);
    const t = raw ? envelopesTurn(raw.trim()) : null;
    if (t) return { id, ...t };
  }
  return null;
}

// Claims a turn for this session, once. False when the turn was served already, when another
// tool call's hook is serving it right now, or when state can't be written.
function claimTurn(session, id) {
  let fd = null;
  for (let attempt = 0; attempt < 2 && fd === null; attempt++) {
    try {
      mkdirSync(STATE_DIR, { recursive: true });
      fd = openSync(STAMP_LOCK, 'wx');
    } catch (e) {
      if (!e || e.code !== 'EEXIST') return false;
      try {
        if (Date.now() - statSync(STAMP_LOCK).mtimeMs < STALE_LOCK_MS) return false;
        unlinkSync(STAMP_LOCK);
      } catch { return false; }
    }
  }
  if (fd === null) return false;
  try {
    const stamps = readJson(STAMP_FILE);
    if (isObject(stamps[session]) && stamps[session].turn === id) return false;
    const t = now();
    stamps[session] = { turn: id, at: t.toISOString() };
    for (const [k, v] of Object.entries(stamps)) {
      const at = isObject(v) ? Date.parse(v.at) : NaN;
      if (!Number.isFinite(at) || t.getTime() - at > STAMP_KEEP_MS) delete stamps[k];
    }
    writeJson(STAMP_FILE, stamps);
    return readJson(STAMP_FILE)[session]?.turn === id;
  } finally {
    try { closeSync(fd); } catch { /* ignore */ }
    try { unlinkSync(STAMP_LOCK); } catch { /* ignore */ }
  }
}

// ---------------------------------------------------------------------------
// The injection core
// ---------------------------------------------------------------------------

// Active notes outside core, as the ranker and frame() read them. Never `episodic/`. Core is what
// memory-core.mjs lists in MEMORY.md, so a note the budget leaves out, or a `kind: core` note that
// isn't the owner's ruling, is pushed like any other. A note the rulings sheet lists carries
// `sheetLine`, the line the sheet renders for it, for the per-message entries' resident check; the
// sheet's own budget leaves some out, and those are pushed like any other.
export function loadNotes(today) {
  const active = readStore(STORE).filter((n) => n.meta.status === 'active').map((n) => ({ slug: n.slug, ...n.meta, body: n.body }));
  const inCore = coreSlugs(active);
  const onSheet = rulingsLines(active);
  const notes = [];
  for (const m of active) {
    if (inCore.has(m.slug) || !m.description) continue;
    if (m.valid_until && isIsoDate(m.valid_until) && m.valid_until < today) continue;
    notes.push({
      slug: m.slug, description: m.description, subject: m.subject, body: m.body,
      kind: m.kind, provenance: m.provenance, ruling: m.ruling, applies_to: m.applies_to,
      created: m.created, updated: m.updated, sheetLine: onSheet.get(m.slug) ?? null,
    });
  }
  return notes;
}

const logEvent = (fields) => writeEvent(STATE_DIR, 'inject', fields, now());

// The transcript's size, and the offset of its last compaction boundary at or after `from`, or
// null. Reads only the bytes from `from` (less a small overlap) to the end.
function compactionsSince(path, from) {
  let fd;
  try { fd = openSync(path, 'r'); } catch { return null; }
  try {
    const size = fstatSync(fd).size;
    const start = Math.max(0, Math.min(from, size) - COMPACT_MARK.length);
    const len = size - start;
    let last = null;
    if (len > 0) {
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, start);
      const at = buf.lastIndexOf(COMPACT_MARK);
      if (at >= 0) last = start + at;
    }
    return { size, last };
  } catch { return null; } finally { closeSync(fd); }
}

// The timestamp of the transcript record that holds byte `offset`, or null. A compaction
// boundary is a short system record, so a small window either side of it is enough.
const RECORD_WINDOW = 64 * 1024;
function recordTimeAt(path, offset) {
  let fd;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const start = Math.max(0, offset - RECORD_WINDOW);
    const len = Math.min(size, offset + RECORD_WINDOW) - start;
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, start);
    const at = offset - start;
    const from = buf.lastIndexOf(0x0a, at) + 1;
    const nl = buf.indexOf(0x0a, at);
    const rec = JSON.parse(buf.subarray(from, nl === -1 ? len : nl).toString('utf8'));
    const ms = isObject(rec) && typeof rec.timestamp === 'string' ? Date.parse(rec.timestamp) : NaN;
    return Number.isFinite(ms) ? ms : null;
  } catch { return null; } finally { if (fd !== undefined) closeSync(fd); }
}

// The session's dedupe state, brought up to date with the transcript: `scanned` is how far the
// transcript has been read, `compact` the offset of its latest compaction boundary and `compactAt`
// that boundary's time (null when it can't be read), and `slugs` each pushed note's time and the
// transcript offset at the push.
function sessionState(recent, session, path) {
  let st = isObject(recent[session]) && isObject(recent[session].slugs) ? recent[session] : null;
  if (!st || (path && st.path && st.path !== path)) st = { path: path || null, scanned: 0, compact: null, compactAt: null, slugs: {} };
  if (path) {
    st.path = path;
    const seen = compactionsSince(path, Number(st.scanned) || 0);
    if (seen && seen.size < (Number(st.scanned) || 0)) {
      // A shorter transcript is a different file: start again.
      st.scanned = 0; st.compact = null; st.compactAt = null; st.slugs = {};
    } else if (seen) {
      if (seen.last !== null && seen.last !== st.compact) { st.compact = seen.last; st.compactAt = recordTimeAt(path, seen.last); }
      st.scanned = seen.size;
    }
  }
  return st;
}

// How much of the transcript head is read for the session start, and of the events log's tail.
const HEAD_BYTES = 64 * 1024;
const EVENTS_TAIL_BYTES = 2 * 1024 * 1024;
const EVENTS_FILE = join(STATE_DIR, EVENTS_NAME);

// slug -> the latest `save` instant at or after `since`, from the tail of the events log. The
// after-compaction entry (inject-door.mjs) reads it.
export function savesSince(since) {
  const out = new Map();
  let fd;
  try {
    fd = openSync(EVENTS_FILE, 'r');
    const size = fstatSync(fd).size;
    const len = Math.min(EVENTS_TAIL_BYTES, size);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    for (const line of buf.toString('utf8').split('\n')) {
      let e;
      try { e = JSON.parse(line); } catch { continue; }
      if (!isObject(e) || e.type !== 'save' || typeof e.slug !== 'string') continue;
      const ms = Date.parse(e.ts);
      if (Number.isFinite(ms) && ms >= since && !(out.get(e.slug) > ms)) out.set(e.slug, ms);
    }
  } catch { /* no log: dates alone decide */ } finally { if (fd !== undefined) closeSync(fd); }
  return out;
}

// The session's start as the transcript records it: its first record timestamp, else the file's
// creation time; null when the transcript can't be read.
export function transcriptStart(path) {
  if (typeof path !== 'string' || !path) return null;
  let fd;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(HEAD_BYTES, size));
    readSync(fd, buf, 0, buf.length, 0);
    for (const line of buf.toString('utf8').split('\n')) {
      let rec;
      try { rec = JSON.parse(line); } catch { continue; }
      const ms = isObject(rec) && typeof rec.timestamp === 'string' ? Date.parse(rec.timestamp) : NaN;
      if (Number.isFinite(ms)) return ms;
    }
  } catch { return null; } finally { if (fd !== undefined) closeSync(fd); }
  try {
    const birth = statSync(path).birthtimeMs;
    if (birth > 0) return birth;
  } catch { /* none */ }
  return null;
}

// The session's start, falling back to the dedupe ceiling when the transcript says nothing.
export function sessionStart(path, t) {
  return transcriptStart(path) ?? t.getTime() - DEDUPE_CEILING_MS;
}

// When the harness last read the Directive's imports into this session: its start, or its
// latest compaction when that is later and its time is known. Null when the transcript can't say.
function instructionsLoadedAt(st, path) {
  const start = transcriptStart(path);
  if (start === null) return null;
  return Number.isFinite(st.compactAt) && st.compactAt > start ? st.compactAt : start;
}

// The memory repo's git, its own repo only (`-C` alone would walk up into a parent repo). The
// output, or undefined on any failure.
// Each call is capped at 1 s: a session load makes three, inside the hook's 5 s timeout.
const SHEET_GIT_TIMEOUT_MS = 1000;
function storeGit(args) {
  try {
    const r = spawnSync('git', [`--git-dir=${join(STORE, '.git')}`, `--work-tree=${STORE}`, '-C', STORE, ...args], {
      encoding: 'utf8', timeout: SHEET_GIT_TIMEOUT_MS, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    });
    return r.status === 0 && typeof r.stdout === 'string' ? r.stdout : undefined;
  } catch { return undefined; }
}

// A sheet line as the dedupe state keeps it: a short hash, so the state stays small.
const lineKey = (line) => createHash('sha1').update(String(line).replace(/\r$/, ''), 'utf8').digest('hex').slice(0, 16);

// The entry lines of the RULINGS.md the session loaded at `loadedAt`, as a Set of line keys: the
// blob of the last commit to it a full second before that instant. Null when no commit is that old
// (the session started before the sheet existed), when the file is dirty against HEAD (a store
// commit failed, so a load may have read text no blob holds), or when git fails. A found answer,
// none included, is cached in the session's state under its load instant; a dirty file or a git
// failure is asked again next time.
function loadedSheet(st, loadedAt) {
  const c = st.sheetLoad;
  if (isObject(c) && c.at === loadedAt) return Array.isArray(c.lines) ? new Set(c.lines) : null;
  // `diff --quiet` exits 1 when the file differs from HEAD, which storeGit reads as a failure.
  if (storeGit(['diff', '--quiet', 'HEAD', '--', RULINGS_FILE]) === undefined) return null;
  const before = Math.floor(loadedAt / 1000) - 1;
  const sha = storeGit(['log', '-1', '--format=%H', `--before=@${before}`, '--', RULINGS_FILE]);
  if (sha === undefined) return null;
  let lines = null;
  if (sha.trim()) {
    const blob = storeGit(['show', `${sha.trim()}:${RULINGS_FILE}`]);
    if (blob === undefined) return null;
    lines = [...new Set(blob.split('\n').filter((l) => l.startsWith('- ')).map(lineKey))];
  }
  st.sheetLoad = { at: loadedAt, lines, cachedAt: now().toISOString() };
  return lines && new Set(lines);
}

// A sheet note already in the loaded copy of RULINGS.md: that copy holds the very line the sheet
// renders for it now. A ruling changed or newly listed since the load renders a line the copy
// lacks, so it is still pushed.
function resident(note, loaded) {
  return typeof note.sheetLine === 'string' && loaded !== null && loaded.has(lineKey(note.sheetLine));
}

// Drops pushes older than the ceiling, and sessions left with none and no loaded sheet cached
// inside the ceiling.
function prune(recent, t) {
  const fresh = (iso) => { const ms = Date.parse(iso); return Number.isFinite(ms) && t.getTime() - ms < DEDUPE_CEILING_MS; };
  for (const [s, st] of Object.entries(recent)) {
    if (!isObject(st) || !isObject(st.slugs)) { delete recent[s]; continue; }
    for (const [slug, p] of Object.entries(st.slugs)) {
      if (!isObject(p) || !fresh(p.at)) delete st.slugs[slug];
    }
    if (isObject(st.sheetLoad) && !fresh(st.sheetLoad.cachedAt)) delete st.sheetLoad;
    if (!Object.keys(st.slugs).length && !isObject(st.sheetLoad)) delete recent[s];
  }
  return recent;
}

// Ranks the notes against one turn's text and returns the framed context, or null. Records the
// pushed slugs in the session's dedupe state and logs the push. An entry that picks its notes by
// another rule passes `select(notes) -> [note]`, best first, in place of `text`. `skipResident`
// (the per-message entries) leaves out the sheet notes already loaded; `maxEntries` serves the
// peer push.
export function pushNotes({ text, session, entry, transcriptPath, select, skipResident = false, maxEntries = MAX_ENTRIES }) {
  const query = String(text || '').slice(0, QUERY_CHARS);
  if (!select && isTrivial(query)) return null;
  const t = now();
  const path = typeof transcriptPath === 'string' && transcriptPath ? transcriptPath : null;
  const recent = readJson(RECENT_FILE);
  const st = sessionState(recent, session, path);
  let notes = loadNotes(localDate(t));
  // A loaded sheet newly read is kept even when nothing is pushed, so the next prompt needn't ask
  // git again.
  let fresh = false;
  if (skipResident && notes.some((n) => typeof n.sheetLine === 'string')) {
    const loadedAt = instructionsLoadedAt(st, path);
    const had = st.sheetLoad;
    const loaded = loadedAt === null ? null : loadedSheet(st, loadedAt);
    fresh = st.sheetLoad !== had;
    notes = notes.filter((n) => !resident(n, loaded));
  }
  const keep = () => { recent[session] = st; writeJson(RECENT_FILE, prune(recent, t)); };
  const ranked = select
    ? select(notes).map((note) => ({ slug: note.slug, note }))
    : rankNotes(notes, query);
  if (!ranked.length) { if (fresh) keep(); return null; }
  // Still in context: pushed in this session, inside the ceiling, with no compaction since.
  const inContext = (slug) => {
    const p = st.slugs[slug];
    if (!isObject(p)) return false;
    const at = Date.parse(p.at);
    if (!Number.isFinite(at) || t.getTime() - at >= DEDUPE_CEILING_MS) return false;
    return !(Number.isFinite(st.compact) && st.compact >= (Number(p.offset) || 0));
  };
  const picked = [];
  let used = FRAME_HEADER.length;
  for (const r of ranked) {
    if (picked.length >= maxEntries) break;
    if (inContext(r.slug)) continue;
    const cost = 1 + frame(r.note).length;
    if (used + cost > MAX_CHARS) continue;
    picked.push(r.note);
    used += cost;
  }
  if (!picked.length) { if (fresh) keep(); return null; }
  const context = frameNotes(picked);

  for (const n of picked) st.slugs[n.slug] = { at: t.toISOString(), offset: Number(st.scanned) || 0 };
  keep();
  logEvent({ entry, session: session.slice(0, 8), slugs: picked.map((n) => n.slug), chars: context.length });
  return context;
}

// Delivers notes already chosen, in the order given, under the caller's caps, with no ranking
// and no dedupe check: compaction re-injection and the Door check keep their own rules
// (§10.2). With `record` (compaction) the notes are recorded as pushed now, so the per-message
// entries don't repeat them; the Door check passes `record: false`. `header` opens the list, and
// `suffix` (core, under its switch) follows it. Returns { context, slugs }, or null.
export function pushListed(notes, { session, entry, transcriptPath, header = FRAME_HEADER, maxEntries, maxChars, suffix = '', record = true }) {
  const picked = [];
  let used = header.length;
  for (const n of notes || []) {
    if (picked.length >= maxEntries) break;
    const cost = 1 + frame(n).length;
    if (used + cost > maxChars) continue;
    picked.push(n);
    used += cost;
  }
  const parts = [];
  if (picked.length) parts.push([header, ...picked.map(frame)].join('\n'));
  if (suffix) parts.push(suffix);
  if (!parts.length) return null;
  const context = parts.join('\n\n');

  const t = now();
  const path = typeof transcriptPath === 'string' && transcriptPath ? transcriptPath : null;
  if (picked.length && record) {
    const recent = readJson(RECENT_FILE);
    const st = sessionState(recent, session, path);
    for (const n of picked) st.slugs[n.slug] = { at: t.toISOString(), offset: Number(st.scanned) || 0 };
    recent[session] = st;
    writeJson(RECENT_FILE, prune(recent, t));
  }
  logEvent({ entry, session: session.slice(0, 8), slugs: picked.map((n) => n.slug), chars: context.length });
  return { context, slugs: picked.map((n) => n.slug) };
}

// ---------------------------------------------------------------------------
// Entries
// ---------------------------------------------------------------------------

export function sessionOf(input) {
  return typeof input.session_id === 'string' && input.session_id ? input.session_id : 'unknown';
}

// The ruling cue's lines for one of the owner's turns, each logged as a `cue` event with no text.
function cueLines(text) {
  const classes = cueClasses(text);
  for (const c of classes) writeEvent(STATE_DIR, 'cue', { class: c }, now());
  return classes.map((c) => CUE_LINES[c]);
}

function onPrompt(input) {
  // Once a local day, whatever the prompt: has the nightly job run? (memory-status.mjs)
  watchNightly({ store: STORE, episodicDir: ENV.episodicDir, stateDir: STATE_DIR }, now(), input.prompt);
  const session = sessionOf(input);
  const turn = promptTurn(input.prompt);
  if (!turn) {
    const peer = peerMessageText(input.prompt);
    return peer === null ? null : pushNotes({
      text: peer, session, entry: 'peer', transcriptPath: input.transcript_path, maxEntries: PEER_MAX_ENTRIES,
    });
  }
  const cues = turn.source === 'cron' ? [] : cueLines(turn.text);
  const pushed = pushNotes({ text: turn.text, session, entry: 'prompt', transcriptPath: input.transcript_path, skipResident: true });
  const parts = [...cues, ...(pushed ? [pushed] : [])];
  return parts.length ? parts.join('\n\n') : null;
}

function onToolCall(input) {
  const turn = transcriptTurn(input.transcript_path);
  if (!turn) return null;
  const session = sessionOf(input);
  if (!claimTurn(session, turn.id)) return null;
  return pushNotes({ text: turn.text, session, entry: 'fallback', transcriptPath: input.transcript_path, skipResident: true });
}

// Each event's entry, and whether it also serves a hook firing inside a subagent.
const ENTRIES = {
  UserPromptSubmit: { run: onPrompt },
  PreToolUse: { run: onToolCall },
  PostToolUse: { run: (input) => onRead(input, { pushNotes, sessionOf }), inSubagents: true },
};

function main() {
  let input;
  try { input = JSON.parse(readFileSync(0, 'utf8')); } catch { return; }
  if (!isObject(input)) return;
  const event = input.hook_event_name;
  const entry = Object.hasOwn(ENTRIES, event) ? ENTRIES[event] : null;
  if (!entry) return;
  if (input.agent_id !== undefined && input.agent_id !== null && !entry.inSubagents) return;
  const context = entry.run(input);
  if (!context) return;
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: context } }));
}

if (IS_ENTRYPOINT) {
  try { main(); } catch { /* a push must never fail a turn */ }
  process.exitCode = 0;
}
