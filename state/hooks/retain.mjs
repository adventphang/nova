#!/usr/bin/env node
// retain.mjs — the owner's words don't outlive their purpose (formats §12.4, §12.5).
//
// Episodes exist so the missed-save detector can check each day's rulings, and so a deliberate
// /recall can find what the owner said. Both are served within 30 days, so an episode day is deleted
// once it is more than 30 days old and the detector has processed it. The proof of "processed"
// is the day's row in the verdict ledger (state/memory-verdicts.jsonl), which detect.mjs record
// writes, and which holds the day's date, counts and timestamps only: no slugs, ids or words.
//
//   prune
//       The nightly step. Deletes episodic/<date>*.md for each day older than the cut-off with a
//       ledger row. The cut-off is the local day 30 × 24 hours before now: every episode filed
//       under an earlier day is more than 30 days old, so no episode an anchor may still cite
//       (§5.3) is ever removed, whatever the ledger says. A day file holding an episode younger
//       than that is kept as well. An old day with no row is kept and reported (a `retain-keep`
//       event, for the health line). The detector's scratch files for a deleted day go with it. Episodes are gitignored in the
//       store; a day file that is tracked all the same is removed with a commit of its own.
//   review
//       Rolls the review queue (state/memory-review.md) down to its open items. A resolved or
//       stale line (§12.5) moves to state/memory-review.archive.md, which keeps 90 days. A
//       security line (below) never resolves; it goes stale only after `Memory | a security
//       review line left the queue (stale after 30 days): <line>` reaches state/pending-digest.md,
//       and stays open when that append fails.
//   review --list
//       Prints the queue's lines as `<n> <hash>: <line>`, numbered from 1 (blank lines skipped),
//       so any line can be named, one with `(no slug)` included. `<hash>` is the first 8 hex of the
//       line's SHA-1. It writes nothing.
//   review --dismiss <n> <hash>
//       Moves line <n> of that list to the archive with ` (dismissed <today>)` appended, prints the
//       line in full, and logs a `review-dismiss` event with no text, only `security` (true or
//       false). The hash must match line <n> as it stands, so a queue that moved since --list (the
//       nightly roll) never dismisses another line; a mismatch, or a number the list doesn't hold,
//       refuses (exit 3). The rule (§12.5): Nova may dismiss a line that events have
//       made moot (a trip that is over, a project that closed) on her own judgement. A security
//       line (an authority refusal, exfiltration included, a scrub refusal, or an influence-cap
//       refusal: its reason is memory-io.mjs AUTHORITY_REFUSAL, SCRUB_REFUSAL or
//       INFLUENCE_REFUSAL) may be the only trace of an attempt to plant or overrule a rule, so
//       its dismissal is reported to the owner in full: before the line leaves the queue, `Memory | Nova dismissed a security review line: <line>` goes to
//       state/pending-digest.md, which the morning brief carries. A digest that can't be written
//       refuses (exit 3) and the line stays. A routine dismissal writes no digest line.
//
// Exit codes: 0 done; 1 bad arguments; 3 refused (stdout says why). An unexpected error prints
// `retain unavailable: <reason>` and exits 0, so the nightly job never wedges; the procedure
// treats that line as a failure.
//
// Env (formats §1.2, resolved by memory-env.mjs; tests only): NOVA_STORE, NOVA_STATE_DIR,
//   NOVA_REPO_DIR, NOVA_NO_COMMIT, NOVA_NOW. A forged clock could delete young days, so against the live store
//   every override in memory-env.mjs LIVE_OVERRIDES is refused before anything is read or written
//   (exit 3).
//
// Node built-ins only. British English in prose/comments; American English in identifiers.

import { readdirSync, readFileSync, writeFileSync, existsSync, renameSync, unlinkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { parseEpisodes } from './memory-episodes.mjs';
import { detectFiles, readLedger as readDetectLedger } from './detect.mjs';
import { isIsoDate, addDays, readStore } from './memory-notes.mjs';
import { memoryEnv, assertNoLiveOverrides, liveStateDirFor, within, devicePath, DEVICE_REFUSAL, localDate as localDateStr } from './memory-env.mjs';
import { atomicWrite, logEvent as writeEvent, appendDigest, isSecurityReviewLine } from './memory-io.mjs';
import { git, identityArgs } from './memory-git.mjs';

const IS_ENTRYPOINT =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

// ---------------------------------------------------------------------------
// Configuration (live defaults pinned; every test overrides).
// ---------------------------------------------------------------------------
// How long an episode day is kept (§12.4), and so how far back an anchor reaches (§5.3).
export const KEEP_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

function config(env = process.env) {
  const e = memoryEnv(env);
  return {
    store: e.store,
    live: e.live,
    episodicDir: e.episodicDir,
    stateDir: e.stateDir,
    now: e.now,
    // The detector's night files (§1.3), as detect.mjs names them.
    ...detectFiles(e.stateDir),
    noCommit: e.noCommit,
  };
}

class Refusal extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// ---------------------------------------------------------------------------
// Time: local (machine-TZ) days, as capture files them.
// ---------------------------------------------------------------------------

const nowFromEnv = (env = process.env) => memoryEnv(env).now();

// The oldest day kept: the local day of the instant KEEP_DAYS × 24 hours before now. A day before
// it holds only turns more than KEEP_DAYS days old, because capture files a round under the local
// day of the owner's turn.
function cutoffDate(now) {
  return localDateStr(new Date(now.getTime() - KEEP_DAYS * DAY_MS));
}

// ---------------------------------------------------------------------------
// Shared reads and writes.
// ---------------------------------------------------------------------------

const DAY_FILE = /^(\d{4}-\d{2}-\d{2}).*\.md$/;

// Episode day files, grouped by their date: Map(date -> [file name]).
function episodeDays(cfg) {
  const days = new Map();
  let entries = [];
  try { entries = readdirSync(cfg.episodicDir, { withFileTypes: true }); } catch { return days; }
  for (const e of entries) {
    const m = e.isFile() ? DAY_FILE.exec(e.name) : null;
    if (!m) continue;
    if (!days.has(m[1])) days.set(m[1], []);
    days.get(m[1]).push(e.name);
  }
  return new Map([...days.entries()].sort(([a], [b]) => (a < b ? -1 : 1)));
}

// The verdict ledger, as detect.mjs reads it.
const readLedger = (cfg) => readDetectLedger(cfg.stateDir);

const logEvent = (cfg, type, fields, now) => writeEvent(cfg.stateDir, type, fields, now);

// ---------------------------------------------------------------------------
// prune (§12.4)
// ---------------------------------------------------------------------------

// Defence in depth behind assertNoLiveOverrides: against the live store, the ledger that proves a
// day processed must be the live state folder's, whatever env says.
// A UNC or device spelling of the store is refused here too: no check can tell it from the live one.
function assertPinnedState(cfg) {
  if (devicePath(cfg.store)) throw new Refusal(3, DEVICE_REFUSAL.replace(/^refused: /, ''));
  if (!cfg.live) return;
  const want = liveStateDirFor(cfg.store);
  if (!want || !within(cfg.stateDir, want) || !within(want, cfg.stateDir)) {
    throw new Refusal(3, "the verdict ledger is not the live state folder's, so no live episode day is deleted");
  }
}

// The same for each day file: it must resolve inside the store's own episodic folder, so a linked
// file never takes a deletion elsewhere.
const inStore = (cfg, file) => within(join(cfg.episodicDir, file), cfg.episodicDir);

export function prune({ env = process.env } = {}) {
  const cfg = config(env);
  assertPinnedState(cfg);
  const now = nowFromEnv(env);
  const cutoff = cutoffDate(now);
  const youngest = now.getTime() - KEEP_DAYS * DAY_MS;
  const rows = new Map(readLedger(cfg).map((r) => [r.date, r]));
  const days = episodeDays(cfg);

  const deleted = [];
  // Why an old day stays: no ledger row yet (the detector has not processed it), or a younger
  // episode in its file.
  const kept = { unprocessed: [], young: [] };
  for (const [date, files] of days) {
    if (!(date < cutoff)) continue;
    const row = rows.get(date);
    if (!row) { kept.unprocessed.push(date); continue; }
    if (files.some((f) => holdsYoungEpisode(join(cfg.episodicDir, f), youngest))) { kept.young.push(date); continue; }
    if (!files.every((f) => inStore(cfg, f))) continue;
    deleted.push(date);
  }

  const tracked = deleted.flatMap((date) => removeDay(cfg, date, days.get(date)));
  const committed = commitRemoval(cfg, tracked, now);
  for (const date of deleted) logEvent(cfg, 'retain-delete', { date }, now);
  const keeps = Object.entries(kept).flatMap(([reason, dates]) => dates.map((date) => ({ date, reason })));
  keeps.sort((a, b) => (a.date < b.date ? -1 : 1));
  for (const k of keeps) logEvent(cfg, 'retain-keep', k, now);
  return { cutoff, deleted, kept, tracked, committed };
}

// A day file holding an episode younger than the limit was misfiled; it is kept.
function holdsYoungEpisode(path, youngest) {
  let text = '';
  try { text = readFileSync(path, 'utf8'); } catch { return false; }
  return parseEpisodes(text).some((ep) => {
    const t = Date.parse(ep.ts);
    return Number.isFinite(t) && t >= youngest;
  });
}

// Removes a day's files, and the detector's scratch for it (its bundle, parts and verdicts hold
// the owner's words too). Returns the paths, relative to the store, that git was tracking.
function removeDay(cfg, date, files) {
  const tracked = [];
  for (const f of files) {
    const rel = `episodic/${f}`;
    if (isTracked(cfg.store, rel)) tracked.push(rel);
    try { unlinkSync(join(cfg.episodicDir, f)); } catch { /* already gone */ }
  }
  for (const f of cfg.scratch(date)) {
    try { unlinkSync(f); } catch { /* already gone */ }
  }
  return tracked;
}

function isTracked(store, rel) {
  if (!existsSync(join(store, '.git'))) return false;
  return git(store, ['ls-files', '--error-unmatch', '--', rel]).status === 0;
}

// Episodes are gitignored in the store, so this is the exception: a tracked day file is removed
// from the index too, and the removal committed by explicit path. Its earlier commits still hold
// it, which the caller reports.
function commitRemoval(cfg, tracked, now) {
  if (!tracked.length || cfg.noCommit) return false;
  const rm = git(cfg.store, ['rm', '-q', '--cached', '--ignore-unmatch', '--', ...tracked]);
  if (rm.status !== 0) throw new Error(`git rm failed: ${rm.stderr.trim()}`);
  const msg = `memory-retain: delete ${tracked.length} tracked episode file(s) ${localDateStr(now)}\n\n` +
    'Episodes are kept 30 days (formats §12.4). This file should never have been tracked.';
  // A machine with no git identity (a fresh Linux user) still commits, under Nova's fallback one.
  const c = git(cfg.store, [...identityArgs(cfg.store), 'commit', '-q', '-m', msg, '--', ...tracked]);
  if (c.status !== 0) throw new Error(`git commit failed: ${(c.stderr || c.stdout).trim()}`);
  return true;
}

// ---------------------------------------------------------------------------
// review (§12.5)
// ---------------------------------------------------------------------------

// An item stays open for at most this many days.
export const REVIEW_KEEP_DAYS = 30;
// A rolled-off item is kept in the archive for this many days, then goes for good.
export const ARCHIVE_KEEP_DAYS = 90;

// `- [YYYY-MM-DD] <OP> <slug> — <reason>…`, as apply.mjs reviewLine writes it.
const REVIEW_LINE = /^- \[(\d{4}-\d{2}-\d{2})\] ([A-Z][A-Z-]*) (\(no slug\)|\S+) — /;

// The note a queue line names, as the store holds it now (the one store reader); null for a line
// with no slug.
function noteState(notes, slug) {
  if (slug === '(no slug)') return null;
  const meta = notes.get(slug);
  if (!meta) return { exists: false };
  return { exists: true, status: meta.status, updated: isIsoDate(meta.updated) ? meta.updated : null };
}

// Why a queue line is no longer open: 'resolved', 'stale', or null while it is open.
function closure(notes, line, staleBefore) {
  const m = REVIEW_LINE.exec(line);
  if (!m) return null;
  const [, date, op, slug] = m;
  // A security line (an authority, exfiltration, scrub or influence-cap refusal) never resolves: a save under its
  // slug says nothing about the attempt it records. It leaves by --dismiss or
  // as stale, and either way its digest line reaches the owner.
  if (isSecurityReviewLine(line)) return date < staleBefore ? 'stale' : null;
  const note = noteState(notes, slug);
  if (note) {
    if (op === 'ADD' ? note.exists : (!note.exists || note.status !== 'active' || (note.updated && note.updated > date))) {
      return 'resolved';
    }
  }
  return date < staleBefore ? 'stale' : null;
}

// The queue's lines as --list numbers them: every non-blank line, in order.
function queueLines(text) {
  return text.split(/\r?\n/).filter((l) => l.trim());
}

// The short content hash that names a queue line beside its number.
export const reviewHash = (line) => createHash('sha1').update(line, 'utf8').digest('hex').slice(0, 8);

export function listReview({ env = process.env } = {}) {
  const cfg = config(env);
  let text = '';
  try { text = readFileSync(join(cfg.stateDir, 'memory-review.md'), 'utf8'); } catch { /* empty */ }
  return queueLines(text);
}

// Moves line `n` (1-based, as listReview numbers it) to the archive, marked as dismissed, if
// `hash` is that line's reviewHash; returns the line. The queue is rewritten only if it is
// unchanged since it was read, as rollReview does, because apply.mjs may append while this runs.
export function dismissReview(n, hash, { env = process.env } = {}) {
  const cfg = config(env);
  const queuePath = join(cfg.stateDir, 'memory-review.md');
  const archivePath = join(cfg.stateDir, 'memory-review.archive.md');
  const now = nowFromEnv(env);
  const today = localDateStr(now);
  for (let attempt = 0; attempt < 5; attempt++) {
    let text = '';
    try { text = readFileSync(queuePath, 'utf8'); } catch { /* empty */ }
    const lines = queueLines(text);
    if (!/^[1-9][0-9]*$/.test(String(n)) || Number(n) > lines.length) {
      throw new Refusal(3, `no review line ${String(n).slice(0, 12) || '(none given)'} (the queue holds ${lines.length}; see retain.mjs review --list)`);
    }
    const i = Number(n) - 1;
    if (reviewHash(lines[i]) !== String(hash)) {
      throw new Refusal(3, `review line ${n} is not ${String(hash).slice(0, 12)} (it is ${reviewHash(lines[i])} now); run retain.mjs review --list again`);
    }
    const open = lines.filter((_, k) => k !== i);
    const tmp = `${queuePath}.${process.pid}.tmp`;
    writeFileSync(tmp, open.length ? `${open.join('\n')}\n` : '', 'utf8');
    let current;
    try { current = readFileSync(queuePath, 'utf8'); } catch { current = null; }
    if (current !== text) { try { unlinkSync(tmp); } catch { /* gone */ } continue; }
    // A security line (an authority, exfiltration, scrub or influence-cap refusal) reaches the owner in full before
    // it leaves the queue, so a crash can only report it without dismissing
    // it, never dismiss it unreported; a digest that can't be written dismisses nothing.
    const security = isSecurityReviewLine(lines[i]);
    if (security && !appendDigest(cfg.stateDir, `Memory | Nova dismissed a security review line: ${lines[i]}`, now)) {
      try { unlinkSync(tmp); } catch { /* gone */ }
      throw new Refusal(3, `review line ${n} is a security line and the digest could not be written, so it stays in the queue`);
    }
    // The archive gets the line first, so a crash can only copy it twice, never lose it.
    capArchive(archivePath, addDays(today, -ARCHIVE_KEEP_DAYS), [`${lines[i]} (dismissed ${today})`]);
    renameSync(tmp, queuePath);
    logEvent(cfg, 'review-dismiss', { security }, now);
    return { open: open.length, line: lines[i] };
  }
  throw new Error('the review queue kept changing while a line was dismissed');
}

export function rollReview({ env = process.env } = {}) {
  const cfg = config(env);
  const queuePath = join(cfg.stateDir, 'memory-review.md');
  const archivePath = join(cfg.stateDir, 'memory-review.archive.md');
  const now = nowFromEnv(env);
  const today = localDateStr(now);
  const staleBefore = addDays(today, -REVIEW_KEEP_DAYS);
  const archiveBefore = addDays(today, -ARCHIVE_KEEP_DAYS);
  // apply.mjs may append while this runs, so the queue is rewritten only if it is unchanged since
  // it was read; otherwise the pass starts again.
  for (let attempt = 0; attempt < 5; attempt++) {
    let text;
    try { text = readFileSync(queuePath, 'utf8'); } catch {
      capArchive(archivePath, archiveBefore, []);
      return { open: 0, resolved: 0, stale: 0 };
    }
    const lines = text.split(/\r?\n/).filter((l) => l.trim());
    const notes = new Map(readStore(cfg.store).map((n) => [n.slug, n.meta]));
    const why = lines.map((line) => closure(notes, line, staleBefore));
    if (!why.some(Boolean)) {
      capArchive(archivePath, archiveBefore, []);
      return { open: lines.length, resolved: 0, stale: 0 };
    }
    const tmp = `${queuePath}.${process.pid}.tmp`;
    const openLines = () => lines.filter((_, k) => !why[k]);
    const writeOpen = () => { const o = openLines(); writeFileSync(tmp, o.length ? `${o.join('\n')}\n` : '', 'utf8'); };
    writeOpen();
    let current;
    try { current = readFileSync(queuePath, 'utf8'); } catch { current = null; }
    if (current !== text) { try { unlinkSync(tmp); } catch { /* gone */ } continue; }
    // A security line reaches the owner in full before it leaves the queue, as on --dismiss; one whose digest line can't be written stays open for the next roll.
    let held = false;
    lines.forEach((line, k) => {
      if (why[k] !== 'stale' || !isSecurityReviewLine(line)) return;
      if (!appendDigest(cfg.stateDir, `Memory | a security review line left the queue (stale after 30 days): ${line}`, now)) {
        why[k] = null;
        held = true;
      }
    });
    if (held) writeOpen();
    // The archive gets the lines first, so a crash can only copy a line twice, never lose one.
    capArchive(archivePath, archiveBefore, lines.filter((_, k) => why[k]));
    renameSync(tmp, queuePath);
    return {
      open: openLines().length,
      resolved: why.filter((x) => x === 'resolved').length,
      stale: why.filter((x) => x === 'stale').length,
    };
  }
  throw new Error('the review queue kept changing while it was rolled');
}

// The archive keeps ARCHIVE_KEEP_DAYS: a dated line older than that goes for good, and `added`
// joins the end. An undated line stays, because nothing says how old it is.
function capArchive(archivePath, before, added) {
  let text = null;
  try { text = readFileSync(archivePath, 'utf8'); } catch { /* no archive yet */ }
  if (text === null && !added.length) return;
  const kept = String(text || '').split(/\r?\n/).filter((l) => l.trim()).filter((l) => {
    const m = /^- \[(\d{4}-\d{2}-\d{2})\]/.exec(l);
    return !m || m[1] >= before;
  });
  const out = [...kept, ...added];
  const next = out.length ? `${out.join('\n')}\n` : '';
  if (next === text) return;
  atomicWrite(archivePath, next);
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function list(dates) {
  return dates.join(', ');
}

function printPrune(res) {
  if (res.deleted.length) console.log(`retain: deleted ${res.deleted.length} episode day(s): ${list(res.deleted)}`);
  if (res.tracked.length) {
    console.log(`retain: WARNING ${res.tracked.length} deleted file(s) were tracked in the store's git` +
      `${res.committed ? ' (removal committed)' : ''}; earlier commits still hold them: ${list(res.tracked)}`);
  }
  if (res.kept.unprocessed.length) {
    console.log(`retain: kept ${res.kept.unprocessed.length} old day(s) the detector has not processed: ${list(res.kept.unprocessed)}`);
  }
  if (res.kept.young.length) {
    console.log(`retain: kept ${res.kept.young.length} day(s) holding an episode under ${KEEP_DAYS} days old: ${list(res.kept.young)}`);
  }
  if (!res.deleted.length && !Object.values(res.kept).some((d) => d.length)) {
    console.log(`retain: nothing older than ${res.cutoff} to delete`);
  }
}

function main(argv) {
  const cmd = argv[0] || null;
  const refused = assertNoLiveOverrides('retain');
  if (refused) {
    console.log(refused);
    return 3;
  }
  if (cmd === 'prune') {
    if (argv.length > 1) { console.log(`retain: unknown argument ${argv[1]}`); return 1; }
    let res;
    try { res = prune(); } catch (err) {
      if (err instanceof Refusal) { console.log(`retain: refused: ${err.message}`); return err.code; }
      throw err;
    }
    printPrune(res);
    return 0;
  }
  if (cmd === 'review' && argv[1] === '--list') {
    if (argv.length > 2) { console.log(`retain: unknown argument ${argv[2]}`); return 1; }
    const lines = listReview();
    console.log(lines.length ? lines.map((l, i) => `${i + 1} ${reviewHash(l)}: ${l}`).join('\n') : 'retain: review queue empty');
    return 0;
  }
  if (cmd === 'review' && argv[1] === '--dismiss') {
    if (argv.length > 4) { console.log(`retain: unknown argument ${argv[4]}`); return 1; }
    if (argv.length < 4) { console.log("retain: review --dismiss needs the line's number and its hash from review --list"); return 1; }
    let r;
    try { r = dismissReview(argv[2], argv[3]); } catch (err) {
      if (err instanceof Refusal) { console.log(`retain: refused: ${err.message}`); return err.code; }
      throw err;
    }
    console.log(`retain: dismissed review line ${argv[2]} ${reviewHash(r.line)}: ${r.line}\nretain: ${r.open} open`);
    return 0;
  }
  if (cmd === 'review') {
    if (argv.length > 1) { console.log(`retain: unknown argument ${argv[1]}`); return 1; }
    const r = rollReview();
    const rolled = r.resolved + r.stale;
    console.log(`retain: review queue ${r.open} open; rolled off ${rolled}${rolled ? ` (${r.resolved} resolved, ${r.stale} stale)` : ''}`);
    return 0;
  }
  console.log('retain: usage: retain.mjs prune|review [--list|--dismiss <n> <hash>] (see the header)');
  return 1;
}

if (IS_ENTRYPOINT) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (err) {
    console.log(`retain unavailable: ${err && err.message ? err.message : String(err)}`);
    process.exit(0);
  }
}
