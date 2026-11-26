#!/usr/bin/env node
// memory-status.mjs — the nightly job's status log (formats §12.8).
//
// A failed night must reach the owner as AMBER or RED, never pass for GREEN. Each step of
// procedures/memory-consolidate.md records its outcome here, and memory-health.mjs turns a failed
// or skipped step, or a missed night, into a reason on the health line. When health itself cannot
// run, the job writes one RED line in its place (`health-down`).
//
//   record --date <D> --step <step> --outcome ok|failed|skipped [--code <code>]
//       Appends one row to state/memory-status.jsonl: {date, step, outcome, code, ts}. <D> is the
//       night's day (the day that just ended), <step> one of STEPS, <code> a short kebab-case
//       reason (at most 32 characters). No free text reaches the file. Rows older than 30 days
//       are dropped on each write.
//   health-down --step <step>
//       Appends `- [YYYY-MM-DD HH:MM] Memory | health RED — <step> failed, health didn't run` to
//       state/pending-digest.md: the only line the job writes there itself (step 8).
//
// Exit codes: 0 done; 1 bad arguments, nothing written; 2 (`record`) the write failed, nothing
// recorded. The job carries on either way, so it never wedges on its own log, and health finds
// the night's rows missing.
//
// Env (formats §1.2, resolved by memory-env.mjs): NOVA_STATE_DIR, NOVA_NOW (tests). Exports
// readStatus(stateDir) and the grammar for memory-health.mjs, and watchNightly(cfg, now, prompt),
// the daily check inject.mjs runs for a night that never ran (below).
//
// Node built-ins only. British English in prose and comments; American English in identifiers.

import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { memoryEnv, localIso, localDate } from './memory-env.mjs';
import { readJsonl, readJson, writeJson, atomicWrite, ensureDir, appendDigest, logEvent, DIGEST_FILE } from './memory-io.mjs';
import { parseEpisodes } from './memory-episodes.mjs';

const IS_ENTRYPOINT =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

export const STATUS_FILE = 'memory-status.jsonl';
// The nightly job's steps, in the order it runs them (procedures/memory-consolidate.md).
export const STEPS = Object.freeze(['lock', 'capture', 'detector', 'garden', 'garden-merges', 'retire', 'retain', 'health']);
export const OUTCOMES = Object.freeze(['ok', 'failed', 'skipped']);
const CODE_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export const KEEP_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;

// A row as the file holds it, or null when it breaks the grammar.
function validRow(r) {
  if (!r || !DATE_RE.test(String(r.date)) || !STEPS.includes(r.step) || !OUTCOMES.includes(r.outcome)) return null;
  if (r.code !== null && r.code !== undefined && !CODE_RE.test(String(r.code))) return null;
  if (!Number.isFinite(Date.parse(r.ts))) return null;
  return { date: r.date, step: r.step, outcome: r.outcome, code: r.code ?? null, ts: r.ts };
}

// The file's rows that hold the grammar, oldest first.
export function readStatus(stateDir) {
  return readJsonl(join(stateDir, STATUS_FILE)).map(validRow).filter(Boolean);
}

// True when the row reached the file. A lost write is never reported as recorded: health then
// finds the night without its rows and says so (AMBER, `nightly status not recorded`).
export function record(stateDir, row, now) {
  const keepFrom = localDate(new Date(now.getTime() - KEEP_DAYS * DAY_MS));
  const kept = readStatus(stateDir).filter((r) => r.date >= keepFrom);
  const text = [...kept, row].map((r) => JSON.stringify(r)).join('\n') + '\n';
  try {
    ensureDir(stateDir);
    atomicWrite(join(stateDir, STATUS_FILE), text);
    return true;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// The daily watch: a night that never runs still reaches the owner
// ---------------------------------------------------------------------------

// The nightly job's own health step reports a night that ran. A night that never ran has no
// step to report it, so inject.mjs, which fires on every UserPromptSubmit (crons and the owner's
// turns alike), runs this once a local day, after WATCH_HOUR. Last night's run is over by then,
// so the log should hold a row for yesterday's date; each night it doesn't is a missed night.
// It reads the status log only, apart from the rare fallbacks below, and never throws.
export const WATCH_HOUR = 6;
export const WATCH_STAMP = '.memory-nightly-watch.json';
// After a line it could not write, the watch waits RETRY_MS before it tries again, so a digest
// that stays unwritable costs one check and one failed event an hour, not one every prompt.
export const RETRY_STAMP = '.memory-nightly-watch-retry.json';
export const RETRY_MS = 60 * 60 * 1000;
export const WATCH_RED_NIGHTS = 3;

const dayDiff = (a, b) => Math.round((Date.parse(a) - Date.parse(b)) / DAY_MS);

// With no status log (a fresh install, or a deleted file): the first day capture filed an episode
// under, the first night that needed a run; null when there is none yet, as in a fresh test world.
// Read oldest first, so only the files up to the first one that holds an episode are opened.
function firstCaptured({ episodicDir }) {
  let days = [];
  try { days = readdirSync(episodicDir).filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f)).sort(); } catch { return null; }
  for (const f of days) {
    let text = '';
    try { text = readFileSync(join(episodicDir, f), 'utf8'); } catch { continue; }
    if (parseEpisodes(text).length) return f.slice(0, 10);
  }
  return null;
}

// { level, since } when nights were missed, else null. `since` is the last night that ran, or,
// with no status log, the first day captured (its own night counts as missed).
export function overdue(cfg, now) {
  const yesterday = localDate(new Date(now.getTime() - DAY_MS));
  const dates = readStatus(cfg.stateDir).map((r) => r.date).sort();
  let since = dates[dates.length - 1];
  let missed = since ? dayDiff(yesterday, since) : 0;
  if (!since) {
    since = firstCaptured(cfg);
    if (!since) return null;
    missed = dayDiff(yesterday, since) + 1;
  }
  if (missed < 1) return null;
  return { level: missed >= WATCH_RED_NIGHTS ? 'RED' : 'AMBER', since };
}

export function watchLine({ level, since }) {
  return `Memory | health ${level} — nightly job hasn't run since ${since}`;
}

// The job's own cron firing: when it fires late, past WATCH_HOUR, it is judged by the next prompt,
// after it has recorded its run.
const JOB_TAG = /^\s*\[nova-job:memory-consolidate\]/;

// Writes at most one line a local day, deduped on the day and the level against the digest too
// (two sessions' prompts may race). The day is stamped done only once its line is in the digest,
// or when none was due: a line that could not be written is tried again an hour later.
// `prompt` is the text that fired the hook. Returns the line written, or null.
export function watchNightly(cfg, now, prompt = '') {
  try {
    if (now.getHours() < WATCH_HOUR || JOB_TAG.test(String(prompt))) return null;
    const today = localDate(now);
    const stamp = join(cfg.stateDir, WATCH_STAMP);
    if (readJson(stamp).date === today) return null;
    const retry = join(cfg.stateDir, RETRY_STAMP);
    if (now.getTime() < Date.parse(readJson(retry).after)) return null;
    const backOff = () => writeJson(retry, { after: localIso(new Date(now.getTime() + RETRY_MS)) });
    const done = () => writeJson(stamp, { date: today });
    const late = overdue(cfg, now);
    if (!late) { done(); return null; }
    const line = watchLine(late);
    let digest = '';
    try { digest = readFileSync(join(cfg.stateDir, DIGEST_FILE), 'utf8'); } catch { /* none yet */ }
    const lead = `Memory | health ${late.level} — nightly job hasn't run since`;
    if (digest.split('\n').some((l) => l.startsWith(`- [${today} `) && l.includes(lead))) { done(); return null; }
    if (!appendDigest(cfg.stateDir, line, now)) {
      backOff();
      logEvent(cfg.stateDir, 'nightly-watch', { level: 'failed', code: 'digest-unwritable' }, now);
      return null;
    }
    done();
    logEvent(cfg.stateDir, 'nightly-watch', { level: late.level, since: late.since }, now);
    return line;
  } catch (err) {
    logEvent(cfg.stateDir, 'nightly-watch', { level: 'failed', code: String(err?.code || 'error').slice(0, 32) }, now);
    return null;
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseFlags(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 2) {
    const k = argv[i];
    const v = argv[i + 1];
    if (!['--date', '--step', '--outcome', '--code'].includes(k) || v === undefined || k.slice(2) in out) return null;
    out[k.slice(2)] = v;
  }
  return out;
}

function main(argv) {
  const usage = () => {
    console.log('memory-status: usage: memory-status.mjs record --date <D> --step <step> --outcome ok|failed|skipped [--code <code>] | health-down --step <step>');
    return 1;
  };
  const env = memoryEnv();
  const now = env.now();
  const flags = parseFlags(argv.slice(1));
  if (!flags) return usage();
  if (argv[0] === 'record') {
    const row = validRow({ date: flags.date, step: flags.step, outcome: flags.outcome, code: flags.code ?? null, ts: localIso(now) });
    if (!row || Object.keys(flags).some((k) => !['date', 'step', 'outcome', 'code'].includes(k))) return usage();
    if (!record(env.stateDir, row, now)) {
      console.log('memory-status: write failed, nothing recorded');
      return 2;
    }
    console.log(`memory-status: ${row.date} ${row.step} ${row.outcome}${row.code ? ` (${row.code})` : ''}`);
    return 0;
  }
  if (argv[0] === 'health-down') {
    if (Object.keys(flags).join() !== 'step' || !STEPS.includes(flags.step)) return usage();
    const line = `Memory | health RED — ${flags.step} failed, health didn't run`;
    appendDigest(env.stateDir, line, now);
    console.log(`memory-status: ${line}`);
    return 0;
  }
  return usage();
}

if (IS_ENTRYPOINT) process.exitCode = main(process.argv.slice(2));
