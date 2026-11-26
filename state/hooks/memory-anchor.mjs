// memory-anchor.mjs — quote anchoring: is this ruling the owner's own words? (formats §5)
//
// A rule-type save carries a `ruling`, a quote of the owner. It earns `provenance: owner-stated`
// only when code finds those words in one of the owner's authenticated turns. Everything else is
// kept as a fenced reference fact. apply.mjs calls `anchorRuling` at gate 4 (§3.3) and acts on
// the answer; nothing here writes.
//
// THE ONE JUDGE of what is the owner's turn is memory-turns.mjs (`classifyRecord`, fail closed).
// A tool result, a message from anyone else, a cron prompt, and the pasted or quoted parts of
// the owner's own turn are never candidates: `classifyRecord` gives the owner's words only, or
// nothing.
//
// The two anchors, tried in this order:
//   episode     the episode Nova cites (`episode: <id>`): an authenticated, owner-observed round
//               under 30 days old (§5.3). Episodes are code-written from the owner's turns only.
//   transcript  the current transcript (§5.2, §5.5), re-read for up to 3 seconds before giving
//               up, because transcript writes lag.
//
// Exports:
//   quoteScore(ruling, text) -> 0..1      the §5.1 score; anchors at ANCHOR_THRESHOLD
//   tokens(text)                          the §5.1 normalisation (memory-rank.mjs quoteWords)
//   currentTranscript(dir, sessionId)     the transcript to anchor against, or null
//   ownerTurns(path)                      the text of each authenticated owner turn in it
//   transcriptReader()                    each such turn's { text, ts }, keeping its place between reads
//   ownRepo(store)                        whether the store is a git repo of its own
//   anchorRuling(opts) -> { anchor: 'episode'|'transcript'|null, at }
//
// The live store, and the test overrides refused against it (§5.5), are memory-env.mjs's.
//
// British English in prose and comments; American English in identifiers.

import { readdirSync, realpathSync, statSync, openSync, readSync, closeSync } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { join, resolve } from 'node:path';

import { classifyRecord } from './memory-turns.mjs';
import { findEpisodes } from './memory-episodes.mjs';
import { quoteWords } from './memory-rank.mjs';
import { git as runGit } from './memory-git.mjs';

export const ANCHOR_THRESHOLD = 0.8;
export const EPISODE_MAX_AGE_DAYS = 30;
export const LAG_WAIT_MS = 3000;

const DAY_MS = 24 * 60 * 60 * 1000;
const RETRY_STEP_MS = 200;
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// The channels an episode may anchor from: every authenticated channel.
const EPISODE_CHANNELS = Object.freeze(['telegram', 'terminal']);

// ---------------------------------------------------------------------------
// The match (§5.1)
// ---------------------------------------------------------------------------

// The §5.1 normalisation, which lives with the one tokeniser in memory-rank.mjs.
export const tokens = quoteWords;

function lcs(a, b) {
  const row = new Array(b.length + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    let diag = 0;
    for (let j = 1; j <= b.length; j++) {
      const up = row[j];
      row[j] = a[i - 1] === b[j - 1] ? diag + 1 : Math.max(row[j], row[j - 1]);
      diag = up;
    }
  }
  return row[b.length];
}

// The best window W of the turn, of length min(|T|, n + 2), scored LCS(R, W) / n. A window
// that starts on a token outside the ruling scores no better than the one starting at its
// next ruling token, so only those starts (and the last window) are tried.
export function quoteScore(ruling, text) {
  const R = tokens(ruling);
  const T = tokens(text);
  const n = R.length;
  if (n === 0 || T.length === 0) return 0;
  const inRuling = new Set(R);
  const len = Math.min(T.length, n + 2);
  const starts = new Set([T.length - len]);
  for (let i = 0; i <= T.length - len; i++) if (inRuling.has(T[i])) starts.add(i);
  let best = 0;
  for (const s of starts) {
    best = Math.max(best, lcs(R, T.slice(s, s + len)));
    if (best === n) break;
  }
  return best / n;
}

// A turn holding fewer of the ruling's tokens than the threshold needs cannot match, so a long
// transcript is mostly skipped before any LCS is run.
function matches(ruling, text) {
  const R = tokens(ruling);
  if (R.length === 0) return false;
  const inTurn = new Set(tokens(text));
  const present = R.filter((t) => inTurn.has(t)).length;
  if (present / R.length < ANCHOR_THRESHOLD) return false;
  return quoteScore(ruling, text) >= ANCHOR_THRESHOLD;
}

// ---------------------------------------------------------------------------
// The current transcript (§5.5)
// ---------------------------------------------------------------------------

// The session's own transcript when the harness names the session (CLAUDE_CODE_SESSION_ID, set
// in every Bash child), else the newest top-level transcript. Subagent transcripts live one
// level down, so they are never chosen.
export function currentTranscript(dir, sessionId) {
  if (!dir) return null;
  if (sessionId && SESSION_ID_RE.test(sessionId)) {
    const own = join(dir, `${sessionId}.jsonl`);
    try { if (statSync(own).isFile()) return own; } catch { /* not written yet: fall back */ }
  }
  let newest = null;
  let newestMs = -1;
  let entries = [];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return null; }
  for (const e of entries) {
    if (!e.isFile() || !e.name.toLowerCase().endsWith('.jsonl')) continue;
    const p = join(dir, e.name);
    let ms = -1;
    try { ms = statSync(p).mtimeMs; } catch { continue; }
    if (ms > newestMs) { newest = p; newestMs = ms; }
  }
  return newest;
}

// The text of every authenticated owner turn in a transcript, in both record forms. A
// transcript can run to hundreds of megabytes, so it is read in chunks, and a reader keeps its
// place: a retry reads only what was appended since. Only lines that can carry a turn are
// parsed (a tool result never can); classifyRecord decides the rest.
const CHUNK_BYTES = 4 * 1024 * 1024;

function turnOf(line, out) {
  if (!line.includes('"type":"user"') && !line.includes('"queued_command"')) return;
  if (line.includes('"type":"tool_result"')) return;
  let rec;
  try { rec = JSON.parse(line); } catch { return; }
  const t = classifyRecord(rec);
  if (t && t.authenticated === true && t.text) out.push({ text: t.text, ts: typeof rec.timestamp === 'string' ? rec.timestamp : null });
}

export function transcriptReader() {
  let path = null;
  let offset = 0;
  let decoder = new StringDecoder('utf8');
  let tail = '';
  let turns = [];
  return (p) => {
    if (p !== path) { path = p; offset = 0; decoder = new StringDecoder('utf8'); tail = ''; turns = []; }
    if (!p) return [];
    let fd;
    try { fd = openSync(p, 'r'); } catch { return turns; }
    try {
      const buf = Buffer.alloc(CHUNK_BYTES);
      for (;;) {
        const n = readSync(fd, buf, 0, CHUNK_BYTES, offset);
        if (!n) break;
        offset += n;
        const lines = (tail + decoder.write(buf.subarray(0, n))).split('\n');
        tail = lines.pop();
        for (const line of lines) turnOf(line, turns);
      }
    } catch { /* a read error keeps what was read */ } finally { closeSync(fd); }
    // A last record not yet ended by a newline is read too, and kept for the next read.
    const pending = [];
    if (tail.trim()) turnOf(tail, pending);
    return pending.length ? turns.concat(pending) : turns;
  };
}

export function ownerTurns(path) {
  return transcriptReader()(path).map((t) => t.text);
}

// The latest authenticated turn holding the ruling: { ts } (its timestamp, or null when the record
// carries none), or null when no turn holds it.
function inTranscript(ruling, read, dir, sessionId) {
  const hits = read(currentTranscript(dir, sessionId)).filter((t) => matches(ruling, t.text));
  return hits.length ? { ts: hits[hits.length - 1].ts } : null;
}

// ---------------------------------------------------------------------------
// Episodes (§5.3)
// ---------------------------------------------------------------------------

// The cited episode when it anchors the ruling (its header's timestamp is when the owner said
// it), or null.
function inEpisode(ruling, episodicDir, id, now) {
  if (!id) return null;
  return findEpisodes(episodicDir, id).find((ep) => {
    if (!EPISODE_CHANNELS.includes(ep.channel)) return false;
    if (ep.prov !== 'owner-observed') return false;
    const ts = Date.parse(ep.ts);
    if (Number.isNaN(ts) || now.getTime() - ts >= EPISODE_MAX_AGE_DAYS * DAY_MS) return false;
    return matches(ruling, ep.owner);
  }) || null;
}

const git = (store, args, opts) => runGit(store, args, opts);

// Whether the store is a git repo of its own (a store folder inside some other repo is not).
export function ownRepo(store, opts = { timeout: 20000 }) {
  const top = git(store, ['rev-parse', '--show-toplevel'], opts);
  return top.status === 0 && sameDir(top.stdout.trim(), store);
}

// git prints its top level with links resolved and forward slashes; Windows paths compare
// case-insensitively.
function sameDir(a, b) {
  const norm = (p) => {
    let r;
    try { r = realpathSync.native(p); } catch { r = resolve(p); }
    return r.replace(/\\/g, '/').replace(/\/+$/, '');
  };
  return process.platform === 'win32' ? norm(a).toLowerCase() === norm(b).toLowerCase() : norm(a) === norm(b);
}

// ---------------------------------------------------------------------------
// The decision
// ---------------------------------------------------------------------------

function sleep(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

// opts: { ruling, episode, episodicDir, transcriptDir, sessionId, now (a Date),
//         waitMs (how long to re-read a lagging transcript; at most LAG_WAIT_MS) }
// Returns { anchor, at }: `at` is when the owner said it (the anchoring turn's or episode's
// timestamp), which the note keeps as `ruled_at` (§2.2).
export function anchorRuling(opts) {
  const ruling = String(opts.ruling || '').trim();
  if (!ruling) return { anchor: null, at: null };
  const now = opts.now instanceof Date ? opts.now : new Date();
  const ep = inEpisode(ruling, opts.episodicDir, opts.episode, now);
  if (ep) return { anchor: 'episode', at: ep.ts };
  const read = transcriptReader();
  let turn = inTranscript(ruling, read, opts.transcriptDir, opts.sessionId);
  if (turn) return { anchor: 'transcript', at: turn.ts };
  const wait = Math.min(Math.max(Number(opts.waitMs ?? LAG_WAIT_MS) || 0, 0), LAG_WAIT_MS);
  const deadline = Date.now() + wait;
  while (Date.now() < deadline) {
    sleep(Math.min(RETRY_STEP_MS, Math.max(deadline - Date.now(), 1)));
    turn = inTranscript(ruling, read, opts.transcriptDir, opts.sessionId);
    if (turn) return { anchor: 'transcript', at: turn.ts };
  }
  return { anchor: null, at: null };
}
