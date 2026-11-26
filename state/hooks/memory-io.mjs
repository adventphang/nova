// memory-io.mjs — the Memory modules' shared file helpers (formats §1.3, §13).
//
// One home for what every module reads and writes beside the notes: an atomic write, JSON and
// JSONL state files, and the events log. Each helper fails the way its callers already did: a
// read of a missing or torn file is empty, and a state or log write is best effort, so no helper
// ever wedges a hook or the nightly job.
//
// Exports:
//   isObject(v)                      -> a plain object (not null, not an array)
//   ensureDir(dir)                   -> mkdir -p, best effort
//   atomicWrite(path, text)          -> temp file and rename, so no reader sees a torn file
//   readJson(path)                   -> the object in a JSON file, or {} (missing, torn, not an object)
//   writeJson(path, value)           -> atomic, best effort
//   readJsonl(path)                  -> [object], one per readable line
//   logEvent(stateDir, type, fields, now)
//                                    -> one §13 line in state/memory-events.jsonl: `ts` in local
//                                       time with its offset, then `type`, then the fields. Counters
//                                       and ids only, never text. Best effort.
//   appendDigest(stateDir, line, now)-> `- [YYYY-MM-DD HH:MM] <line>` in state/pending-digest.md,
//                                       which the morning brief carries to the owner (§3.4, §12.6).
//                                       True when the line reached the file. Never throws.
//   AUTHORITY_REFUSAL, SCRUB_REFUSAL, INFLUENCE_REFUSAL
//                                    -> the reasons apply.mjs gives a refused /remember in its
//                                       review-queue line (an authority refusal covers
//                                       exfiltration too; an influence-cap refusal is a save that
//                                       tried to change or override a standing note of the
//                                       owner's); one source, so the writer and
//                                       retain.mjs's classifier cannot drift.
//   isSecurityReviewLine(line)       -> true for a review-queue line holding any of them
//                                       anywhere, so a line in an odd shape still counts.
//
// Node built-ins only. British English in prose and comments; American English in identifiers.

import { readFileSync, writeFileSync, appendFileSync, mkdirSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';

import { localIso, localStamp } from './memory-env.mjs';

export const EVENTS_FILE = 'memory-events.jsonl';
export const DIGEST_FILE = 'pending-digest.md';

// The security refusals' reasons, as apply.mjs writes them to state/memory-review.md.
export const AUTHORITY_REFUSAL = 'authority check refused the write:';
export const SCRUB_REFUSAL = 'applier scrub refused the write:';
export const INFLUENCE_REFUSAL = 'influence cap —';
const SECURITY_REFUSALS = [AUTHORITY_REFUSAL, SCRUB_REFUSAL, INFLUENCE_REFUSAL];
export const isSecurityReviewLine = (line) => SECURITY_REFUSALS.some((r) => String(line).includes(r));

export const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export function ensureDir(dir) {
  try { mkdirSync(dir, { recursive: true }); } catch { /* fail-open */ }
}

export function atomicWrite(path, text) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text, 'utf8');
  renameSync(tmp, path);
}

export function readJson(path) {
  try {
    const v = JSON.parse(readFileSync(path, 'utf8'));
    return isObject(v) ? v : {};
  } catch { return {}; }
}

export function writeJson(path, value) {
  try {
    ensureDir(dirname(path));
    atomicWrite(path, `${JSON.stringify(value)}\n`);
  } catch { /* state is best effort: a lost write costs one repeat */ }
}

export function readJsonl(path) {
  let text = '';
  try { text = readFileSync(path, 'utf8'); } catch { return []; }
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { const v = JSON.parse(line); if (isObject(v)) out.push(v); } catch { /* a torn line is skipped */ }
  }
  return out;
}

export function logEvent(stateDir, type, fields = {}, now = new Date()) {
  try {
    ensureDir(stateDir);
    appendFileSync(join(stateDir, EVENTS_FILE), `${JSON.stringify({ ts: localIso(now), type, ...fields })}\n`, 'utf8');
  } catch { /* the events log is best effort */ }
}

export function appendDigest(stateDir, line, now = new Date()) {
  try {
    ensureDir(stateDir);
    appendFileSync(join(stateDir, DIGEST_FILE), `- [${localStamp(now)}] ${line}\n`, 'utf8');
    return true;
  } catch { return false; /* fail-open: the caller decides what a lost line costs */ }
}
