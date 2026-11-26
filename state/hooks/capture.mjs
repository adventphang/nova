#!/usr/bin/env node
// capture.mjs — Nova's memory store: episode capture (formats §11).
//
// Reads one day's MAIN-session transcripts off disk and appends one episode per ROUND: one
// authenticated owner turn (Telegram from the owner's chat id, or the owner's Claude app prompt;
// the classifier is memory-turns.mjs) plus what they saw of Nova's reply. Harness text, cron prompts,
// notifications, peer messages and tool output never make an episode. NO model call. NEVER
// writes a note or MEMORY.md: that is apply.mjs's job alone.
//
// The nightly consolidation cron (procedures/memory-consolidate.md) runs this as step 1. It can
// also be run by hand for a given day.
//
// Invocation:  node state/hooks/capture.mjs [--date YYYY-MM-DD] [--catch-up N] [--dry-run]
//   --date      day to capture (the machine's local date). Default: today.
//   --catch-up  also capture any of the N days before --date that has owner turns but no
//               run-log line (a night the cron never fired). Days before the run log's first
//               run are never treated as missed.
//   --dry-run   print the episodes that WOULD be appended; write nothing.
// Every non-dry run appends one JSON line per date it captured to the run log
// (state/memory-capture-runs.jsonl, gitignored), 0 episodes included, so "fired and found
// nothing" can be told apart from "never fired". It prints one stats line per date.
// Env (formats §1.2, resolved by memory-env.mjs; tests only): NOVA_TRANSCRIPT_DIR, NOVA_STORE,
//   NOVA_STATE_DIR, NOVA_NOW, NOVA_OWNER_CHAT_ID. A run
//   that targets the live store with any of the overrides in memory-env.mjs LIVE_OVERRIDES set is
//   refused (exit 3).
//
// HARD GUARANTEES:
//   - Only the owner's real words: a round needs an authenticated turn, and its `Owner:` side is
//     the owner's words with outside text (fences, quoted lines, a pasted email) removed.
//   - Excludes background work: the <sessionId>/subagents/ trees are never read, and sidechain
//     records are skipped.
//   - Scrubs both sides of every round (scrub.mjs; the owner's side with ownTurn, so their first
//     person is an identifier for the health pair rule). A round with a credential on either side is not
//     written, and a `capture-drop` event records its class, never its text.
//   - The episode file is APPEND-ONLY, gitignored local audit.
//   - IDEMPOTENT: an id already in a header for that date means the round is present, so a day
//     captured twice holds each round once.
//   - FAIL-OPEN: the module never wedges the cron; a round it cannot scrub is dropped, never
//     written raw.
//
// British English in prose/comments; American English in identifiers.

'use strict';

import { readdirSync, readFileSync, appendFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

import { scrubText } from './scrub.mjs';
import { rounds } from './memory-turns.mjs';
import { memoryEnv, assertNoLiveOverrides, localDate as localDateStr, localIso } from './memory-env.mjs';

const IS_ENTRYPOINT =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

// ---------------------------------------------------------------------------
// Configuration (overridable for tests; live defaults pinned).
// ---------------------------------------------------------------------------
// Episodes anchor rulings (formats §5.3), so the live store's are read only from its own
// transcripts, and a run that sets a test override is refused (§5.5).
const ENV = memoryEnv();
const TRANSCRIPT_DIR = ENV.transcriptDir;
const EPISODIC_DIR = ENV.episodicDir;
const STATE_DIR = ENV.stateDir;
// One JSON line per captured date: counts only, never text.
const RUN_LOG = join(STATE_DIR, 'memory-capture-runs.jsonl');
// Counters with no text (formats §13).
const EVENTS_LOG = join(STATE_DIR, 'memory-events.jsonl');

// Each side of a round is capped at this many characters (formats §11.2).
const SIDE_CAP = 4000;
const TRUNCATED = '…[truncated]';
// The scrub refuses input over 50k, so each side is cut to this before scrubbing. The tail
// beyond SIDE_CAP is never written, so cutting there cannot hide a credential that is written.
const SCRUB_INPUT_CAP = 40000;

// ---------------------------------------------------------------------------
// CLI parse and dates
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const out = { dryRun: false, date: null, catchUp: 0 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--date') { out.date = argv[++i] || null; }
    else if (a.startsWith('--date=')) { out.date = a.slice('--date='.length); }
    else if (a === '--catch-up') { out.catchUp = Number(argv[++i]) || 0; }
    else if (a.startsWith('--catch-up=')) { out.catchUp = Number(a.slice('--catch-up='.length)) || 0; }
  }
  return out;
}

// The local date `days` before a YYYY-MM-DD local date.
function daysBefore(dateStr, days) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return localDateStr(new Date(y, m - 1, d - days));
}

// ---------------------------------------------------------------------------
// Transcripts: MAIN sessions only. The per-session <sessionId>/subagents/ trees are excluded
// by construction: only the top-level *.jsonl files are read, and no directory is descended.
// ---------------------------------------------------------------------------
function listMainTranscripts(dir = TRANSCRIPT_DIR) {
  let entries = [];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  return entries
    .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.jsonl'))
    .map((e) => join(dir, e.name));
}

// The records of one transcript, parsed lazily so a large file is never held as objects.
function* transcriptRecords(text) {
  let start = 0;
  while (start < text.length) {
    let end = text.indexOf('\n', start);
    if (end === -1) end = text.length;
    const line = text.slice(start, end).trim();
    start = end + 1;
    if (!line) continue;
    try { yield JSON.parse(line); } catch { /* a torn or junk line is skipped */ }
  }
}

// ---------------------------------------------------------------------------
// Ids and idempotency.
//
// id = e-<first 8 of sessionId>-<first 12 of the owner's record's uuid, without dashes>.
// ---------------------------------------------------------------------------
function entryId(sessionId, uuid) {
  return `e-${String(sessionId || 'unknown').slice(0, 8)}-${String(uuid || 'nouuid').replace(/-/g, '').slice(0, 12)}`;
}

// Ids already in a header of any file for this date. A body never adds an id: only a header line
// counts.
const HEADER_ID_RE = /^## \S+ .*\[id:(e-[^\]\s]+)\]\s*$/;
function existingIds(targetDate, episodicDir = EPISODIC_DIR) {
  const ids = new Set();
  let entries = [];
  try { entries = readdirSync(episodicDir, { withFileTypes: true }); } catch { return ids; }
  for (const e of entries) {
    if (!e.isFile() || !e.name.startsWith(targetDate) || !e.name.toLowerCase().endsWith('.md')) continue;
    let txt = '';
    try { txt = readFileSync(join(episodicDir, e.name), 'utf8'); } catch { continue; }
    for (const line of txt.split(/\r?\n/)) {
      const m = HEADER_ID_RE.exec(line);
      if (m) ids.add(m[1]);
    }
  }
  return ids;
}

// ---------------------------------------------------------------------------
// Episode build and render (formats §11.2).
// ---------------------------------------------------------------------------

// A body line that would read as a header or a round field is escaped with a leading `\`.
const ESCAPE_LINE_RE = /^(## |Owner:|Nova:|session:)/;
function escapeLines(text) {
  return text.split('\n').map((l) => (ESCAPE_LINE_RE.test(l) ? `\\${l}` : l)).join('\n');
}

function capSide(text) {
  if (text.length <= SIDE_CAP) return text;
  return text.slice(0, SIDE_CAP - TRUNCATED.length).trimEnd() + TRUNCATED;
}

// One side of a round, scrubbed. Returns { text } or { refuse: class }.
function scrubSide(raw, ownTurn) {
  const input = String(raw).replace(/\r\n?/g, '\n').slice(0, SCRUB_INPUT_CAP);
  const r = scrubText(input, { ownTurn });
  if (!r || r.refuse) {
    const hit = r && Array.isArray(r.hits) ? r.hits.find((h) => h.action === 'refuse') : null;
    return { refuse: hit && hit.class ? hit.class : 'scrub-error' };
  }
  return { text: capSide(escapeLines(r.clean.trim())) };
}

// A round -> { episode } | { drop: class } | null (nothing of the owner's to record).
function buildEpisode(round, fallbackSession) {
  const { turn, replies } = round;
  if (!turn || !turn.authenticated || !turn.uuid || !turn.timestamp) return null;
  if (!turn.text || !turn.text.trim()) return null;
  const owner = scrubSide(turn.text, true);
  if (owner.refuse) return { drop: owner.refuse };
  if (!owner.text) return null;
  let nova = '(no reply)';
  if (replies.length > 0) {
    const side = scrubSide(replies.join('\n\n'), false);
    if (side.refuse) return { drop: side.refuse };
    if (side.text) nova = side.text;
  }
  const sessionId = turn.sessionId || fallbackSession;
  return {
    episode: {
      id: entryId(sessionId, turn.uuid),
      ts: turn.timestamp,
      channel: turn.channel,
      sessionId,
      queued: turn.queued === true,
      owner: owner.text,
      nova,
    },
  };
}

function renderEpisode(ep) {
  return [
    `## ${ep.ts}  [prov:owner-observed] [channel:${ep.channel}] [id:${ep.id}]`,
    `Owner: ${ep.owner}`,
    `Nova: ${ep.nova}`,
    `session: ${String(ep.sessionId).slice(0, 8)} · queued: ${ep.queued ? 'yes' : 'no'}`,
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Run log: the checkable record of every non-dry run. A date with owner turns and
// no line written after it ended is a night the cron never fired; --catch-up uses that test.
// Returns the logged dates, and `since`: the local day the log began (its earliest run). A day
// before `since` predates the record, so it is never counted as missed.
// ---------------------------------------------------------------------------
function readRunLog(runLog) {
  const dates = new Set();
  let since = null;
  let txt = '';
  try { txt = readFileSync(runLog, 'utf8'); } catch { return { dates, since }; }
  for (const line of txt.split('\n')) {
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (!r || typeof r.date !== 'string') continue;
    const ran = r.ranAt ? new Date(r.ranAt) : null;
    const day = ran && !Number.isNaN(ran.getTime()) ? localDateStr(ran) : r.date;
    // Only a run made after the day ended covers it: a mid-day manual run leaves the evening
    // uncaptured, so that date stays open to catch-up.
    if (day > r.date) dates.add(r.date);
    if (!since || day < since) since = day;
  }
  return { dates, since };
}

// One pass over every main transcript, bucketing rounds by the local day of the owner's turn.
// Returns Map date -> { transcripts:Set, turns, episodes[], alreadyPresent, drops[], already:Set }.
function collect(dates, transcripts, episodicDir) {
  const out = new Map();
  for (const d of dates) {
    out.set(d, { transcripts: new Set(), turns: 0, episodes: [], alreadyPresent: 0, drops: [],
      already: existingIds(d, episodicDir), seen: new Set() });
  }

  for (const tpath of transcripts) {
    let txt;
    try { txt = readFileSync(tpath, 'utf8'); } catch { continue; }
    const fallbackSession = tpath.replace(/\\/g, '/').split('/').pop().replace(/\.jsonl$/i, '');
    for (const round of rounds(transcriptRecords(txt))) {
      const when = new Date(round.turn.timestamp);
      if (Number.isNaN(when.getTime())) continue;
      const bucket = out.get(localDateStr(when));
      if (!bucket) continue;
      bucket.transcripts.add(tpath);
      bucket.turns++;
      const built = buildEpisode(round, fallbackSession);
      if (!built) continue;
      if (built.drop) { bucket.drops.push(built.drop); continue; }
      const ep = built.episode;
      if (bucket.already.has(ep.id)) { bucket.alreadyPresent++; continue; }
      if (bucket.seen.has(ep.id)) continue;
      bucket.seen.add(ep.id);
      bucket.episodes.push(ep);
    }
  }

  // Stable order: by timestamp, then id.
  for (const bucket of out.values()) {
    bucket.episodes.sort((x, y) => {
      if (x.ts !== y.ts) return x.ts < y.ts ? -1 : 1;
      return x.id < y.id ? -1 : x.id > y.id ? 1 : 0;
    });
  }
  return out;
}

// Counts for one date. `transcripts` is the files with owner turns ON that date.
function statsLine(bucket, onDisk) {
  return `transcripts=${bucket.transcripts.size} (of ${onDisk} on disk) turns=${bucket.turns} ` +
    `new=${bucket.episodes.length} already=${bucket.alreadyPresent} dropped=${bucket.drops.length}`;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
function runCapture({
  date = null, dryRun = false, catchUp = 0,
  transcriptDir = TRANSCRIPT_DIR, episodicDir = EPISODIC_DIR, runLog = RUN_LOG, eventsLog = EVENTS_LOG,
  now = new Date(), log = console.log,
} = {}) {
  const targetDate = date || localDateStr(now);
  const transcripts = listMainTranscripts(transcriptDir);

  const { dates: logged, since } = readRunLog(runLog);
  const prior = [];
  for (let k = catchUp; k >= 1; k--) {
    const d = daysBefore(targetDate, k);
    if (since && d >= since && !logged.has(d)) prior.push(d);
  }

  const buckets = collect([...prior, targetDate], transcripts, episodicDir);
  // A prior day with no owner turns is a day Nova was down, not a missed fire.
  const dates = [...prior.filter((d) => buckets.get(d).turns > 0), targetDate];

  if (dryRun) {
    for (const d of dates) {
      const bucket = buckets.get(d);
      const tag = d === targetDate ? '' : '  catch-up';
      log(`# capture --dry-run  date=${d}${tag}  ${statsLine(bucket, transcripts.length)}`);
      log(`# would append ${bucket.episodes.length} new episode(s); ${bucket.already.size} already present`);
      for (const ep of bucket.episodes) {
        log('');
        log(renderEpisode(ep));
      }
    }
    return 0;
  }

  try { mkdirSync(episodicDir, { recursive: true }); } catch { /* fail-open */ }

  let code = 0;
  for (const d of dates) {
    const bucket = buckets.get(d);
    const caughtUp = d !== targetDate;
    if (bucket.episodes.length > 0) {
      try {
        appendFileSync(join(episodicDir, `${d}.md`), bucket.episodes.map(renderEpisode).join('\n\n') + '\n\n', 'utf8');
      } catch (err) {
        // FAIL-OPEN: never wedge the cron. No run-log line either, so a later run retries.
        log(`capture: ${d}: append failed: ${err && err.message ? err.message : err}`);
        code = 1;
        continue;
      }
    }
    if (bucket.drops.length > 0) {
      try {
        mkdirSync(dirname(eventsLog), { recursive: true });
        const ts = localIso(now);
        appendFileSync(eventsLog, bucket.drops.map((klass) => JSON.stringify({ ts, type: 'capture-drop', class: klass })).join('\n') + '\n', 'utf8');
      } catch (err) {
        log(`capture: ${d}: events-log write failed: ${err && err.message ? err.message : err}`);
        code = 1;
      }
    }
    try {
      mkdirSync(dirname(runLog), { recursive: true });
      appendFileSync(runLog, JSON.stringify({
        date: d, ranAt: now.toISOString(), caughtUp,
        transcripts: bucket.transcripts.size, turns: bucket.turns,
        appended: bucket.episodes.length, alreadyPresent: bucket.alreadyPresent, dropped: bucket.drops.length,
      }) + '\n', 'utf8');
    } catch (err) {
      log(`capture: ${d}: run-log write failed: ${err && err.message ? err.message : err}`);
      code = 1;
    }
    const what = caughtUp ? 'caught up (missed night)' : 'captured';
    log(`capture: ${d}: ${what}: appended ${bucket.episodes.length} episode(s) | ${statsLine(bucket, transcripts.length)}`);
  }
  return code;
}

function main() {
  const refused = assertNoLiveOverrides('capture');
  if (refused) {
    console.log(refused);
    return 3;
  }
  return runCapture({ ...parseArgs(process.argv.slice(2)), now: ENV.now() });
}

// FAIL-OPEN: never a stack trace, never wedge the session. Runs ONLY as a CLI.
if (IS_ENTRYPOINT) {
  try {
    const code = main();
    process.exit(typeof code === 'number' ? code : 0);
  } catch (err) {
    const reason = err && err.message ? err.message : String(err);
    console.log(`capture unavailable: ${reason}`);
    process.exit(0);
  }
}

export { runCapture, buildEpisode, renderEpisode, entryId, existingIds };
