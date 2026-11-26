#!/usr/bin/env node
// memory-health.mjs — the nightly health line: is memory doing its job? (formats §12.6)
//
// One `Memory | health <LEVEL> — …` line over the last 7 days: saves by provenance
// (the owner's by anchor), save misses and retrieval misses from the detector's verdict ledger,
// redactions and refusals by class, the REPORT lines, expiries and retirements, core and the
// rulings sheet against their budgets, the review queue's age and its dismissals, injections by
// path, the ruling cues, retention's kept days, and the nightly job's own failures. It reads the events log (§13), the verdict
// ledger, the job's status log (§12.8), the review queue, the notes, the episodes and the store's
// git history. It writes one trend record to
// `state/memory-health.log` on every run. With `--digest` (the nightly job) it also appends the
// line to `state/pending-digest.md`, on an AMBER or RED night only: the
// morning brief carries `Memory |` lines, and a GREEN night stays in the log.
//
// Levels (exit codes): GREEN 0, AMBER 10, RED 20.
//   RED     the alert: in the last 7 days, misses and repeats are above zero and saves are zero; the
//           same step of the nightly job failed on 2 or more runs in a row; or no nightly run for
//           3 or more nights (the job's status log, memory-status.mjs, §12.8).
//   AMBER   a step of the latest run failed or was skipped (one the run never recorded counts as
//           skipped, unless its lock failed and stopped it), or a night was missed: the newest run
//           is more than 36 hours old, or the night before it has no run.
//           Also AMBER: core is over its budget; the rulings sheet is 80% full or over its budget
//           (over budget, its oldest rulings are pushed instead); a review item is more than 14
//           days old; state/memory-missed.md holds a finding more than a day after the night that
//           found it (a ruling is saved within a day); or the detector is behind (a day before
//           yesterday, after the first ledger row, with rounds and no row; or a day retention kept
//           as `unprocessed`).
//
// Usage:  node state/hooks/memory-health.mjs [--json] [--digest [--date <D>]]
//   --digest judges one night, <D> (default yesterday's local date): a night with no rows in the
//   status log is AMBER (`nightly status not recorded`), never read from an older night's rows.
//   Without --digest the latest night in the log is read.
// Env (formats §1.2, resolved by memory-env.mjs): NOVA_STORE, NOVA_STATE_DIR, NOVA_NOW. Exports gather(cfg), assess(m) and render(m) for
//   reuse; the CLI runs only as the entry point.
//
// British English in prose and comments; American English in identifiers.

'use strict';

import { readFileSync, readdirSync, appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { readStore } from './memory-notes.mjs';
import { memoryEnv, localDate } from './memory-env.mjs';
import { readJsonl, appendDigest } from './memory-io.mjs';
import { git as runGit } from './memory-git.mjs';
import { parseEpisodes } from './memory-episodes.mjs';
import {
  coreMeasure, coreOverflow, rulingsMeasure, rulingsOverflow, CORE_MAX_LINES, CORE_MAX_TOKENS, RULINGS_MAX_LINES, RULINGS_MAX_TOKENS,
} from './memory-core.mjs';
import { ownRepo } from './memory-anchor.mjs';
import { readStatus, STEPS } from './memory-status.mjs';

const IS_ENTRYPOINT =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

export const WINDOW_DAYS = 7;
export const REVIEW_AGE_AMBER_DAYS = 14;
// The rulings sheet is AMBER from this share of either limit: routing rulings to their files is
// how it makes room, and that takes a few nights.
export const RULINGS_AMBER_SHARE = 0.8;
// A finding in state/memory-missed.md is due a save within this long of the night that found it.
export const MISSED_WAIT_HOURS = 24;
const DAY_MS = 24 * 60 * 60 * 1000;
// The nightly job (§12.8): a run older than this means a night was missed.
export const STALE_RUN_HOURS = 36;
// A step failing on this many runs in a row, or this many missed nights, is RED.
export const RED_FAILED_RUNS = 2;
export const RED_MISSED_NIGHTS = 3;
// Health's own failure reaches the digest as RED the night it happens (step 8), so health never
// counts its own step.
const RUN_STEPS = STEPS.filter((st) => st !== 'health');
const WORST = { failed: 2, skipped: 1, ok: 0 };

const PROVENANCE_ORDER = ['owner-stated', 'self', 'external-untrusted'];
const ANCHOR_ORDER = ['transcript', 'episode', 'unknown'];
// `entry` of an inject event (§13) -> the path it reports under.
const INJECT_PATHS = { prompt: 'message', fallback: 'message', read: 'read', door: 'door', compact: 'compaction', peer: 'peer' };
const PATH_LABELS = { message: 'message', read: 'read', door: 'Door', compaction: 'compaction', peer: 'peer' };
// A merge retires the note it folds away (§12.3), so it counts as a retirement.
const LIFECYCLE = { expire: 'expired', retire: 'retired', merge: 'retired', close: 'closed', supersede: 'superseded' };
// The §3.5 save pattern: retires and closes are not saves.
const SAVE_SUBJECT = /^remember: \S+ \((add|update)\)/;

export function config(env = process.env) {
  const e = memoryEnv(env);
  return { store: e.store, stateDir: e.stateDir, now: e.now() };
}

// ---------------------------------------------------------------------------
// Readers (each fails open to empty)
// ---------------------------------------------------------------------------

const readText = (p) => { try { return readFileSync(p, 'utf8'); } catch { return ''; } };

// The store's notes (memory-notes.mjs readStore, the one reader).
function listNotes(store) {
  return readStore(store).map((n) => ({ ...n.meta, slug: n.slug }));
}

const git = (store, ...args) => runGit(store, args, { timeout: 20000 });

// Saves in the store's history inside the window.
function gitSaves(store, since, until) {
  const log = git(store, 'log', `--since=${since.toISOString()}`, `--until=${until.toISOString()}`, '--format=%s');
  if (log.status !== 0) return null;
  return log.stdout.split('\n').filter((s) => SAVE_SUBJECT.test(s)).length;
}

const bump = (obj, key, n = 1) => { obj[key] = (obj[key] || 0) + n; };

function precision(rows) {
  let relevant = 0, total = 0;
  for (const r of rows) {
    const i = r.injections || {};
    relevant += Number(i.relevant) || 0;
    total += (Number(i.relevant) || 0) + (Number(i.irrelevant) || 0);
  }
  return total ? relevant / total : null;
}
const classesOf = (v) => String(v || 'unknown').split(',').map((s) => s.trim()).filter(Boolean);

// The nightly job's runs from its status log (§12.8): null with no log. Each step of the latest
// run (by night date) with its outcome (the worst of its rows), its code, and how many runs in a
// row it has failed; and how many nights were missed, either since the newest run (more than
// STALE_RUN_HOURS old) or between it and the run before.
//
// `judged` (--digest: the job's night <D>) names the night to judge. With no rows for it, the
// night is `notRecorded`, never read from the last night that has rows: a lost log must not pass
// for an older clean night.
function nightlyRuns(rows, now, judged = null) {
  if (!rows.length) return judged ? { latest: null, steps: [], missedNights: 0, notRecorded: true } : null;
  const byDate = new Map();
  for (const r of rows) {
    if (!byDate.has(r.date)) byDate.set(r.date, new Map());
    const steps = byDate.get(r.date);
    const prev = steps.get(r.step);
    if (!prev || WORST[r.outcome] > WORST[prev.outcome]) steps.set(r.step, r);
  }
  const dates = [...byDate.keys()].sort().reverse();
  const notRecorded = judged !== null && !byDate.has(judged);
  if (judged && !notRecorded) dates.splice(0, dates.indexOf(judged));
  const latest = notRecorded ? new Map() : byDate.get(dates[0]);
  const stopped = latest.get('lock')?.outcome === 'failed';
  const steps = [];
  for (const step of notRecorded ? [] : RUN_STEPS) {
    const r = latest.get(step);
    if (!r && stopped) continue;
    const outcome = r ? r.outcome : 'skipped';
    const code = r ? r.code : 'not-recorded';
    let runs = 0;
    if (outcome === 'failed') {
      for (const d of dates) {
        if (byDate.get(d).get(step)?.outcome !== 'failed') break;
        runs++;
      }
    }
    steps.push({ step, outcome, code, runs });
  }
  const newest = Math.max(...rows.map((r) => Date.parse(r.ts)));
  const hours = (now.getTime() - newest) / (60 * 60 * 1000);
  const stale = hours > STALE_RUN_HOURS ? Math.round(hours / 24) - 1 : 0;
  const gap = dates[1] ? Math.round((Date.parse(dates[0]) - Date.parse(dates[1])) / DAY_MS) - 1 : 0;
  return { latest: notRecorded ? null : dates[0], steps, missedNights: Math.max(stale > 0 ? stale : gap, 0), notRecorded };
}

// ---------------------------------------------------------------------------
// Gather
// ---------------------------------------------------------------------------

export function gather(cfg = config()) {
  const { store, stateDir, now, night: judgedNight = null } = cfg;
  const since = new Date(now.getTime() - WINDOW_DAYS * DAY_MS);
  const nightSince = new Date(now.getTime() - DAY_MS);
  const today = localDate(now);
  const firstDay = localDate(since);
  const yesterday = localDate(new Date(now.getTime() - DAY_MS));

  const notes = listNotes(store);
  const bySlug = new Map(notes.map((n) => [n.slug, n]));
  const inWindow = (ts, from = since) => {
    const t = Date.parse(ts);
    return Number.isFinite(t) && t >= from.getTime() && t <= now.getTime();
  };
  const events = readJsonl(join(stateDir, 'memory-events.jsonl'));
  const week = events.filter((e) => inWindow(e.ts));

  // Saves, by provenance; the owner's by anchor. An event without `anchor` reads the note's.
  const saves = { total: 0, byProvenance: {}, byAnchor: {}, git: null };
  for (const e of week.filter((x) => x.type === 'save')) {
    saves.total++;
    const prov = PROVENANCE_ORDER.includes(e.provenance) ? e.provenance : 'external-untrusted';
    bump(saves.byProvenance, prov);
    if (prov === 'owner-stated') {
      const anchor = 'anchor' in e ? e.anchor : bySlug.get(e.slug)?.anchor;
      bump(saves.byAnchor, ANCHOR_ORDER.includes(anchor) ? anchor : 'unknown');
    }
  }
  const repo = ownRepo(store);
  saves.git = repo ? gitSaves(store, since, now) : null;

  // Misses: save misses are `missed`, `late` and a restated open finding (the row's
  // `save_repeats`); retrieval misses are `repeat`. Only rows for days in the window count.
  const ledger = readJsonl(join(stateDir, 'memory-verdicts.jsonl'));
  const judged = ledger.filter((r) => typeof r.date === 'string' && r.date >= firstDay && r.date <= today);
  const v = (k) => judged.reduce((s, r) => s + (Number(r.verdicts?.[k]) || 0), 0);
  const misses = {
    save: { missed: v('missed'), late: v('late'), repeat: judged.reduce((s, r) => s + (Number(r.save_repeats) || 0), 0) },
    retrieval: { repeat: v('repeat') },
    contradicts: v('contradicts'),
    daysJudged: new Set(judged.map((r) => r.date)).size,
    roundsJudged: judged.reduce((s, r) => s + (Number(r.rounds) || 0), 0),
  };
  misses.save.total = misses.save.missed + misses.save.late + misses.save.repeat;
  misses.retrieval.total = misses.retrieval.repeat;

  // Episodes captured in the window, by day file.
  const captured = { rounds: 0, days: {} };
  let dayFiles = [];
  try { dayFiles = readdirSync(join(store, 'episodic')).filter((f) => /^\d{4}-\d{2}-\d{2}.*\.md$/.test(f)); } catch { /* none */ }
  for (const f of dayFiles) {
    const date = f.slice(0, 10);
    if (date < firstDay || date > today) continue;
    const n = parseEpisodes(readText(join(store, 'episodic', f))).length;
    captured.rounds += n;
    bump(captured.days, date, n);
  }

  // Redactions and refusals by class (scrub, authority, live-override, core budget, …).
  const redactions = { total: 0, byClass: {} };
  const refusals = { total: 0, byClass: {} };
  for (const e of week) {
    if (e.type === 'redact') { redactions.total++; bump(redactions.byClass, classesOf(e.class)[0]); }
    if (e.type === 'refuse') for (const c of classesOf(e.class)) { refusals.total++; bump(refusals.byClass, c); }
  }
  const reports = week.filter((e) => e.type === 'report').length;

  const lifecycle = Object.fromEntries([...new Set(Object.values(LIFECYCLE))].map((k) => [k, 0]));
  for (const e of week) if (LIFECYCLE[e.type]) lifecycle[LIFECYCLE[e.type]]++;

  // Core against its budget, measured as the eligible set would make it.
  const m = coreMeasure(notes);
  const core = {
    lines: m.lines, tokens: m.tokens, maxLines: CORE_MAX_LINES, maxTokens: CORE_MAX_TOKENS, fits: m.fits,
    overflow: coreOverflow(notes).length,
  };

  // The rulings sheet against its budget (§8.1), measured as its eligible set would make it.
  const rm = rulingsMeasure(notes);
  const rulings = {
    lines: rm.lines, tokens: rm.tokens, maxLines: RULINGS_MAX_LINES, maxTokens: RULINGS_MAX_TOKENS, fits: rm.fits,
    overflow: rulingsOverflow(notes).length,
    share: Math.max(rm.lines / RULINGS_MAX_LINES, rm.tokens / RULINGS_MAX_TOKENS),
  };

  // The ruling cues and the review dismissals in the window: counts, never injections.
  const cues = { total: 0, standing: 0, repeat: 0 };
  for (const e of week.filter((x) => x.type === 'cue')) {
    cues.total++;
    if (e.class === 'standing' || e.class === 'repeat') cues[e.class]++;
  }
  // A security dismissal (an authority, exfiltration, scrub or influence-cap refusal) is counted apart too; its
  // line has already gone to the digest in full (retain.mjs), so it sets no level here.
  const dismissals = week.filter((e) => e.type === 'review-dismiss');
  const reviewDismissed = { total: dismissals.length, security: dismissals.filter((e) => e.security === true).length };

  // The review queue's open items, and the oldest one's age in days.
  const dates = readText(join(stateDir, 'memory-review.md')).split('\n')
    .map((l) => /^- \[(\d{4}-\d{2}-\d{2})\]/.exec(l)?.[1]).filter(Boolean).sort();
  const reviewQueue = {
    open: dates.length, oldest: dates[0] || null,
    oldestDays: dates[0] ? Math.round((Date.parse(today) - Date.parse(dates[0])) / DAY_MS) : null,
  };

  // Injections by path.
  const injections = { total: 0, byPath: { message: 0, read: 0, door: 0, compaction: 0, peer: 0 }, notes: 0, chars: 0 };
  for (const e of week.filter((x) => x.type === 'inject')) {
    injections.total++;
    bump(injections.byPath, INJECT_PATHS[e.entry] || 'message');
    injections.notes += Array.isArray(e.slugs) ? e.slugs.length : 0;
    injections.chars += Number(e.chars) || 0;
  }

  // Retention: the night's kept old days by reason, and its deletions. Null until it runs.
  const night = events.filter((e) => inWindow(e.ts, nightSince));
  const keeps = night.filter((e) => e.type === 'retain-keep');
  const deletes = night.filter((e) => e.type === 'retain-delete');
  let episodeDaysKept = null;
  if (keeps.length || deletes.length) {
    episodeDaysKept = { total: keeps.length, byReason: {}, deleted: deletes.length };
    for (const e of keeps) bump(episodeDaysKept.byReason, String(e.reason || 'unknown'));
  }
  // The detector is behind on a day before yesterday with rounds and no ledger row (tonight's run
  // may still judge yesterday), and on any day retention kept as `unprocessed`. Days before the
  // ledger's first row predate the detector, so an empty ledger is never behind.
  const recorded = new Set(ledger.map((r) => r.date));
  const firstNightly = ledger.filter((r) => typeof r.date === 'string').map((r) => r.date).sort()[0];
  const behind = new Set(Object.entries(captured.days)
    .filter(([d, n]) => n > 0 && firstNightly && d > firstNightly && d < yesterday && !recorded.has(d))
    .map(([d]) => d));
  for (const e of keeps) if (e.reason === 'unprocessed' && typeof e.date === 'string') behind.add(e.date);
  misses.behindDays = [...behind].sort();

  // Findings waiting in state/memory-missed.md more than MISSED_WAIT_HOURS after the night that
  // found them: a section whose ledger row is not yet delivered and was processed that long ago.
  const processed = new Map(ledger.filter((r) => !r.delivered_at && typeof r.processed_at === 'string').map((r) => [r.date, Date.parse(r.processed_at)]));
  let waiting = 0;
  let section = null;
  for (const l of readText(join(stateDir, 'memory-missed.md')).split(/\r?\n/)) {
    const h = /^## (\d{4}-\d{2}-\d{2})\s*$/.exec(l);
    if (h) { section = h[1]; continue; }
    if (!section || !/^- (?:missed|repeat|contradicts) \[/.test(l)) continue;
    const at = processed.get(section);
    if (Number.isFinite(at) && now.getTime() - at > MISSED_WAIT_HOURS * 60 * 60 * 1000) waiting++;
  }
  misses.waiting = waiting;

  return {
    now: now.toISOString(), today, windowDays: WINDOW_DAYS,
    saves, misses, captured: { rounds: captured.rounds }, redactions, refusals, reports, lifecycle,
    core, rulings, reviewQueue, reviewDismissed, injections, cues, episodeDaysKept,
    nightly: nightlyRuns(readStatus(stateDir), now, judgedNight),
    // The share of the sampled message pushes the nightly judge found relevant, over the
    // nightly rows in the window; null when nothing was labelled.
    injectionPrecision: precision(judged),
  };
}

// ---------------------------------------------------------------------------
// Assess and render
// ---------------------------------------------------------------------------

export function assess(m) {
  const reasons = [];
  let level = 'GREEN';
  const missCount = m.misses.save.total + m.misses.retrieval.total;
  const saveCount = Math.max(m.saves.total, m.saves.git || 0);
  const alert = missCount > 0 && saveCount === 0;
  if (alert) {
    level = 'RED';
    reasons.push(`ALERT, ${missCount} miss(es) and no saves in ${m.windowDays} days`);
  }
  const red = [];
  const amber = [];
  const n = m.nightly;
  if (n) {
    if (n.notRecorded) amber.push('nightly status not recorded');
    for (const st of n.steps.filter((x) => x.outcome !== 'ok')) {
      const code = st.code ? ` (${st.code})` : '';
      if (st.outcome === 'failed' && st.runs >= RED_FAILED_RUNS) red.push(`${st.step} failed ${st.runs} nights${code}`);
      else amber.push(`${st.step} ${st.outcome}${code}`);
    }
    if (n.missedNights >= RED_MISSED_NIGHTS) red.push(`no nightly run for ${n.missedNights} night(s)`);
    else if (n.missedNights > 0) amber.push(`no nightly run for ${n.missedNights} night(s)`);
  }
  if (red.length) level = 'RED';
  reasons.push(...red);
  if (!m.core.fits) amber.push('core over budget');
  if (m.rulings.overflow) amber.push(`rulings sheet is full: ${grouped(m.rulings.overflow)} ruling(s) left out (pushed instead)`);
  else if (m.rulings.share >= RULINGS_AMBER_SHARE) {
    amber.push(`rulings sheet is ${Math.floor(m.rulings.share * 100)}% full; route rulings to their files (memory-garden.md)`);
  }
  if (m.reviewQueue.oldestDays !== null && m.reviewQueue.oldestDays > REVIEW_AGE_AMBER_DAYS) {
    amber.push(`a review item is ${m.reviewQueue.oldestDays} days old`);
  }
  if (m.misses.waiting) {
    amber.push(`memory-missed.md has ${grouped(m.misses.waiting)} finding(s) waiting more than a day; save or dismiss them`);
  }
  if (m.misses.behindDays.length) {
    amber.push(`the detector is behind (${m.misses.behindDays.length} day(s): ${m.misses.behindDays.join(', ')})`);
  }
  if (amber.length && level === 'GREEN') level = 'AMBER';
  reasons.push(...amber);
  return { level, reasons, alert };
}

const grouped = (n) => Number(n).toLocaleString('en-GB');
// "k v, k v" over the keys in `order` (then any others, sorted), leaving out zeros.
function parts(counts, order = null, labels = {}) {
  const keys = order ? [...order, ...Object.keys(counts).filter((k) => !order.includes(k)).sort()] : Object.keys(counts).sort();
  return keys.filter((k) => counts[k]).map((k) => `${labels[k] || k} ${grouped(counts[k])}`).join(', ');
}
const withParts = (total, inner) => (inner ? `${grouped(total)} (${inner})` : grouped(total));

export function render(m, a = assess(m)) {
  const s = m.saves;
  const prov = PROVENANCE_ORDER.filter((p) => s.byProvenance[p]).map((p) => {
    const anchors = p === 'owner-stated' ? parts(s.byAnchor, ANCHOR_ORDER) : '';
    return `${p} ${s.byProvenance[p]}${anchors ? ` [${anchors}]` : ''}`;
  }).join(', ');
  const gitNote = s.git !== null && s.git !== s.total ? `, ${grouped(s.git)} in git` : '';
  const mi = m.misses;
  const c = m.core;
  const rq = m.reviewQueue;
  const inj = m.injections;
  const clauses = [
    `saves ${withParts(s.total, prov)}${gitNote}`,
    `save misses ${withParts(mi.save.total, parts({ missed: mi.save.missed, late: mi.save.late, repeat: mi.save.repeat }, ['missed', 'late', 'repeat']))}`,
    `retrieval misses ${withParts(mi.retrieval.total, parts({ repeat: mi.retrieval.repeat }))}`,
    `contradicts ${grouped(mi.contradicts)}`,
    `captured ${grouped(m.captured.rounds)} round(s), judged ${grouped(mi.daysJudged)} day(s)`,
    `redacted ${withParts(m.redactions.total, parts(m.redactions.byClass))}`,
    `refused ${withParts(m.refusals.total, parts(m.refusals.byClass))}`,
    `REPORT ${grouped(m.reports)} in ${grouped(s.total)} saves`,
    Object.entries(m.lifecycle).map(([k, n]) => `${k} ${grouped(n)}`).join(', '),
    `core ${grouped(c.lines)}/${grouped(c.maxLines)} lines, ${grouped(c.tokens)}/${grouped(c.maxTokens)} tokens`
      + (c.overflow ? `, ${grouped(c.overflow)} left out` : ''),
    `rulings ${grouped(m.rulings.lines)}/${grouped(m.rulings.maxLines)} lines, ${grouped(m.rulings.tokens)}/${grouped(m.rulings.maxTokens)} tokens`
      + (m.rulings.overflow ? `, ${grouped(m.rulings.overflow)} left out` : ''),
  ];
  clauses.push(rq.open ? `review queue ${grouped(rq.open)}, oldest ${rq.oldestDays} day(s)` : 'review queue empty');
  clauses.push(`review dismissed ${grouped(m.reviewDismissed.total)}`
    + (m.reviewDismissed.security ? ` (${grouped(m.reviewDismissed.security)} security)` : ''));
  clauses.push(inj.total
    ? `injections ${withParts(inj.total, parts(inj.byPath, ['message', 'read', 'door', 'compaction', 'peer'], PATH_LABELS))}, ${grouped(inj.notes)} note(s), ${grouped(inj.chars)} chars`
    : 'injections 0');
  clauses.push(withParts(m.cues.total, parts({ standing: m.cues.standing, repeat: m.cues.repeat }, ['standing', 'repeat'])).replace(/^/, 'cues '));
  if (m.episodeDaysKept) {
    const k = m.episodeDaysKept;
    clauses.push(`old episode days kept ${withParts(k.total, parts(k.byReason))}, deleted ${grouped(k.deleted)}`);
  }
  if (m.injectionPrecision !== null) clauses.push(`injection precision ${Math.round(m.injectionPrecision * 100)}%`);
  const lead = a.reasons.length ? `${a.reasons.join('; ')} — ` : '';
  return `Memory | health ${a.level} — ${lead}${m.windowDays} days to ${m.today}: ${clauses.join('; ')}`;
}

// The night --digest judges: `--date <D>`, else yesterday's local date, the day that just ended
// (the job fires after midnight). Undefined on a bad date, so the run is refused.
function nightOf(argv, now) {
  const i = argv.indexOf('--date');
  if (i < 0) return localDate(new Date(now.getTime() - DAY_MS));
  const d = argv[i + 1];
  return /^\d{4}-\d{2}-\d{2}$/.test(String(d)) ? d : undefined;
}

function main(argv) {
  const cfg = config();
  if (argv.includes('--digest')) {
    cfg.night = nightOf(argv, cfg.now);
    if (cfg.night === undefined) {
      process.stdout.write('memory-health: usage: memory-health.mjs [--json] [--digest [--date YYYY-MM-DD]]\n');
      return 1;
    }
  }
  const m = gather(cfg);
  const a = assess(m);
  const line = render(m, a);
  // The trend record: the only write. *.log is gitignored.
  try {
    mkdirSync(cfg.stateDir, { recursive: true });
    appendFileSync(join(cfg.stateDir, 'memory-health.log'),
      `${JSON.stringify({ ts: m.now, level: a.level, reasons: a.reasons, ...m, now: undefined })}\n`, 'utf8');
  } catch { /* fail-open */ }
  // The digest line, in the shape apply.mjs writes (§3.4), for AMBER and RED only.
  if (argv.includes('--digest') && a.level !== 'GREEN') appendDigest(cfg.stateDir, line, cfg.now);
  if (argv.includes('--json')) process.stdout.write(`${JSON.stringify({ ...m, ...a, line }, null, 2)}\n`);
  else process.stdout.write(`${line}\n`);
  return a.level === 'RED' ? 20 : a.level === 'AMBER' ? 10 : 0;
}

if (IS_ENTRYPOINT) process.exitCode = main(process.argv.slice(2));
