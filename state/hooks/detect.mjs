#!/usr/bin/env node
// detect.mjs — the nightly missed-save detector (formats §12.2).
//
// Nothing the owner says should be silently lost. Each night this compares their rulings with what
// Nova saved, in three moves: CODE GATHERS, A MODEL JUDGES, CODE VALIDATES.
//
//   prepare --date D
//       Gathers the day's inputs into state/.memory-detect.<D>.json: the day's rounds (the
//       owner's authenticated turns, queued deliveries included, each with Nova's reply to their
//       turn before it), the `remember:` save commits in the store, the commits to governing files
//       in Nova's repo, the active notes, and `open_findings`: the `missed`
//       findings of the last OPEN_FINDING_DAYS days still waiting in state/memory-missed.md (id,
//       date, quote, routed_to, subject), so a ruling the owner states again on a later day is judged a
//       repeat, not a second miss. The ledger holds no text, so the list is the only
//       place their quotes live: once Nova has consumed it, nothing is open. It reads episodes, git,
//       notes and that list only. Episodes are written by capture.mjs from authenticated turns alone (the classifier
//       is memory-turns.mjs), so no tool result, harness text or other sender's message can
//       reach the bundle. It never reads a transcript. The judge's input is split into parts,
//       state/.memory-detect.<D>.part-<n>.json, each holding at most PART_BUDGET_CHARS of
//       rounds plus the day's saves, commits and notes, so one judgement takes a bounded time.
//   (the model)
//       procedures/memory-consolidate.md has a subagent judge each part file, one at a time,
//       and write state/.memory-detect.<D>.part-<n>.verdicts.json.
//       Each bundle also carries a sample of the day's message pushes (at most INJECTION_SAMPLE
//       notes, each with the id of the round that brought it), for the judge to label relevant or
//       irrelevant.
//   record --date D
//       Checks every verdict row against the prepared bundle and drops each one that fails with
//       a `detect-reject` event: an id that is not a prepared round, a verdict outside the enum,
//       a quote that is not the owner's words in that round, an unknown slug, a destination outside the
//       path grammar, a `repeat_of` that names no open finding. A `repeat` names what failed: the
//       note (`slug`), the governing file that held the rule (`routed_to`, no slug), or the open
//       finding the owner restated (`repeat_of`). Then it appends the day's findings to state/memory-missed.md (the list Nova
//       reads at boot and in the morning brief) and one row to state/memory-verdicts.jsonl (counts
//       and verdict classes only: never text, never a slug, because the ledger outlives the
//       episodes; a repeat's note is named in the findings), and deletes the night's scratch files. Every part needs its
//       verdicts file; a day with no rounds has no parts. A day already in the ledger is refused
//       (exit 3), so a re-run never counts a day twice.
//   consumed
//       Run by Nova once she has acted on the list: empties state/memory-missed.md and stamps
//       `delivered_at` on the ledger rows whose findings it held.
//   pending --date D [--catch-up N]
//       Prints, one per line, the dates the night should process: D unless it is already in the
//       ledger, and each of the N days before D that has an episode file and no ledger row. Days
//       before the ledger's first row predate the detector and are never processed.
//
// Exit codes: 0 done; 1 malformed input or arguments, nothing written; 3 refused (stdout says
// why). An unexpected error prints `detect unavailable: <reason>` and exits 0, so the nightly
// job never wedges; the procedure treats that line as a failure.
//
// Env (formats §1.2, resolved by memory-env.mjs; tests only): NOVA_STORE, NOVA_STATE_DIR,
//   NOVA_REPO_DIR, NOVA_NOW. A finding becomes a note only through Nova's /remember, which
//   anchors the quote to the cited episode itself (§5.3). But a forged clock or repo would change
//   what a day's bundle holds, so against the live store
//   every override in memory-env.mjs LIVE_OVERRIDES is refused before anything is read or written
//   (exit 3), as in every other entry point.
//
// Node built-ins only. British English in prose/comments; American English in identifiers.

import { readdirSync, readFileSync, appendFileSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { parseEpisodes } from './memory-episodes.mjs';
import { isSlug, isPathRef, oneLine, readStore, MIN_RULING_WORDS, MAX_RULING_WORDS, MAX_RULING_CHARS } from './memory-notes.mjs';
import { quoteWords as tokens } from './memory-rank.mjs';
import { memoryEnv, assertNoLiveOverrides, localDate as localDateStr, localIso } from './memory-env.mjs';
import { atomicWrite, readJsonl, logEvent as writeEvent } from './memory-io.mjs';
import { git } from './memory-git.mjs';

const IS_ENTRYPOINT =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

// ---------------------------------------------------------------------------
// Configuration (live defaults pinned; every test overrides).
// ---------------------------------------------------------------------------
// The detector's files in a state folder (§1.3): the ledger, the findings, and one night's bundle,
// its parts and their verdicts. retain.mjs names them through this too.
export function detectFiles(stateDir) {
  return {
    missed: join(stateDir, 'memory-missed.md'),
    ledger: join(stateDir, 'memory-verdicts.jsonl'),
    prepared: (d) => join(stateDir, `.memory-detect.${d}.json`),
    part: (d, n) => join(stateDir, `.memory-detect.${d}.part-${n}.json`),
    verdicts: (d, n) => join(stateDir, `.memory-detect.${d}.part-${n}.verdicts.json`),
    // The night's scratch files for a day: the bundle, its parts and their verdicts.
    scratch: (d) => {
      let names = [];
      try { names = readdirSync(stateDir); } catch { /* none */ }
      return names.filter((f) => f === `.memory-detect.${d}.json` || f.startsWith(`.memory-detect.${d}.part-`)).map((f) => join(stateDir, f));
    },
  };
}

function config(env = process.env) {
  const { store, episodicDir, stateDir, repoDir, now } = memoryEnv(env);
  return { store, episodicDir, stateDir, repoDir, now, ...detectFiles(stateDir) };
}

// The verdicts (§12.2), in the ledger's order.
export const VERDICTS = Object.freeze(['saved', 'governed', 'late', 'missed', 'repeat', 'contradicts', 'one-off']);
// A verdict that names the note holding the ruling. `contradicts` names the note or the file, and
// `repeat` the note, the governing file that held the rule, or the open finding restated.
const NEEDS_SLUG = new Set(['saved', 'late']);
// How far back a `missed` finding still waiting for Nova counts as open for a cross-day repeat.
export const OPEN_FINDING_DAYS = 14;
// What goes to Nova.
const FOR_NOVA = new Set(['missed', 'repeat', 'contradicts']);

// Governing files (§12.2), in Nova's repo.
const REPO_GOVERNING = [/^procedures\//, /^\.claude\/skills\//, /^\.claude\/commands\//, /^MANUAL\.md$/];

// Nova's reply before a round is context, so the bundle keeps its last part only.
export const NOVA_BEFORE_CAP = 1500;
// One judgement's rounds, in characters of JSON. With each side capped (4,000 characters for the
// owner's, NOVA_BEFORE_CAP for Nova's), a part holds at least ten rounds, and a typical day is one part.
export const PART_BUDGET_CHARS = 60000;

const SCHEMA = 1;

// Injection precision: how many of the day's message pushes the judge labels.
export const INJECTION_SAMPLE = 10;
export const INJECTION_LABELS = Object.freeze(['relevant', 'irrelevant']);
// The per-message entries (§10.1). The others pick notes by a file or a draft, not by the owner's turn.
const MESSAGE_ENTRIES = new Set(['prompt', 'fallback']);
// A push is tied to the latest round of its session that started at most this long after it (the
// hook fires as the owner's turn arrives, and the turn's record can carry a slightly later time) and at
// most TURN_BEFORE_MS before it.
const TURN_AFTER_MS = 60 * 1000;
const TURN_BEFORE_MS = 10 * 60 * 1000;

// ---------------------------------------------------------------------------
// Time: local (machine-TZ) days, as capture files them.
// ---------------------------------------------------------------------------

function isDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const t = new Date(y, m - 1, d);
  return t.getFullYear() === y && t.getMonth() === m - 1 && t.getDate() === d;
}

function dayStart(dateStr, plusDays = 0) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Date(y, m - 1, d + plusDays);
}

// The day's commits are those from the start of D to the end of D+1, or to now if sooner: a
// save Nova makes after midnight for an evening ruling is still that day's save.
function windowFor(dateStr, now) {
  const since = dayStart(dateStr);
  const end = dayStart(dateStr, 2);
  const until = now.getTime() < end.getTime() && now.getTime() > since.getTime() ? now : end;
  return { since, until };
}

// ---------------------------------------------------------------------------
// prepare: code gathers.
// ---------------------------------------------------------------------------

// Episodes the owner's authenticated turns made: a round on Telegram or the Claude app (the
// channels §5.3 trusts).
const ROUND_CHANNELS = new Set(['telegram', 'terminal']);

function dayRounds(cfg, dateStr) {
  let names = [];
  try {
    names = readdirSync(cfg.episodicDir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.md') && e.name.startsWith(dateStr))
      .map((e) => e.name)
      .sort();
  } catch { return []; }
  const seen = new Set();
  const eps = [];
  for (const name of names) {
    let text = '';
    try { text = readFileSync(join(cfg.episodicDir, name), 'utf8'); } catch { continue; }
    for (const ep of parseEpisodes(text)) {
      if (ep.prov !== 'owner-observed') continue;
      if (!ROUND_CHANNELS.has(ep.channel)) continue;
      if (!ep.owner || seen.has(ep.id)) continue;
      seen.add(ep.id);
      eps.push(ep);
    }
  }
  eps.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : 0));
  // Nova's reply before a round is the previous round's `Nova:` side, in the same session.
  const lastReply = new Map();
  return eps.map((ep) => {
    const session = ep.id.split('-')[1] || '';
    const before = lastReply.has(session) ? lastReply.get(session) : null;
    lastReply.set(session, ep.nova && ep.nova !== '(no reply)' ? ep.nova : null);
    return { id: ep.id, ts: ep.ts, channel: ep.channel, owner: ep.owner, nova_before: capBefore(before) };
  });
}

function capBefore(text) {
  if (!text) return null;
  return text.length <= NOVA_BEFORE_CAP ? text : `…${text.slice(text.length - NOVA_BEFORE_CAP)}`;
}

function gitLog(dir, args) {
  if (!existsSync(join(dir, '.git'))) return null;
  const r = git(dir, ['log', ...args]);
  return r.ok ? r.stdout : null;
}

function inWindow(iso, win) {
  const t = Date.parse(iso);
  return Number.isFinite(t) && t >= win.since.getTime() && t < win.until.getTime();
}

function daySaves(cfg, win) {
  const out = gitLog(cfg.store, [`--since=${win.since.toISOString()}`, `--until=${win.until.toISOString()}`, '--format=%H%x09%cI%x09%s']);
  if (!out) return [];
  const saves = [];
  for (const line of out.split('\n')) {
    const [sha, ts, subject] = line.split('\t');
    const m = /^remember: (\S+) \((add|update)\)/.exec(subject || '');
    if (!m || !inWindow(ts, win)) continue;
    saves.push({ commit: sha.slice(0, 12), ts, slug: m[1], op: m[2] });
  }
  return saves.reverse();
}

function governingCommits(dir, win, keep, prefix, repo) {
  const out = gitLog(dir, [`--since=${win.since.toISOString()}`, `--until=${win.until.toISOString()}`, '--name-only', '--format=%x1e%H%x09%cI%x09%s']);
  if (!out) return [];
  const commits = [];
  for (const block of out.split('\x1e')) {
    const lines = block.split('\n');
    const [sha, ts, subject] = (lines[0] || '').split('\t');
    if (!sha || !inWindow(ts, win)) continue;
    const paths = lines.slice(1).map((p) => p.trim()).filter((p) => p && keep(p));
    if (paths.length) commits.push({ repo, commit: sha.slice(0, 12), ts, subject: oneLine(subject), paths: paths.map((p) => prefix + p) });
  }
  return commits.reverse();
}

// The active notes (memory-notes.mjs readStore, the one reader), by slug.
function activeNotes(cfg) {
  return readStore(cfg.store).filter((n) => n.meta.status === 'active')
    .map(({ slug, meta }) => ({ slug, kind: meta.kind, subject: meta.subject, description: meta.description, ruling: meta.ruling }));
}

// The day's sample of message pushes (§12.2): [{ id, slug, path: 'message' }], at most
// INJECTION_SAMPLE, spread evenly over the day. Each is one note a per-message push carried
// (`inject` events, §13), tied to the round of the owner's that brought it: the latest round of the
// same session that began within the push's window. A note no longer active, and a push no round
// explains, are left out. Ids and slugs only, never text.
function injectionSample(cfg, dateStr, rounds, active) {
  const bySession = new Map();
  for (const r of rounds) {
    const s = r.id.split('-')[1] || '';
    if (!bySession.has(s)) bySession.set(s, []);
    bySession.get(s).push({ id: r.id, t: Date.parse(r.ts) });
  }
  const items = [];
  const seen = new Set();
  const events = readJsonl(join(cfg.stateDir, 'memory-events.jsonl'))
    .filter((e) => e.type === 'inject' && MESSAGE_ENTRIES.has(e.entry) && Array.isArray(e.slugs) && typeof e.session === 'string')
    .map((e) => ({ ...e, t: Date.parse(e.ts) }))
    .filter((e) => Number.isFinite(e.t) && localDateStr(new Date(e.t)) === dateStr)
    .sort((a, b) => a.t - b.t);
  for (const e of events) {
    const round = (bySession.get(e.session) || [])
      .filter((r) => r.t <= e.t + TURN_AFTER_MS && r.t >= e.t - TURN_BEFORE_MS)
      .sort((a, b) => b.t - a.t)[0];
    if (!round) continue;
    for (const slug of e.slugs) {
      if (typeof slug !== 'string' || !active.has(slug)) continue;
      const key = `${round.id} ${slug}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push({ id: round.id, slug, path: 'message' });
    }
  }
  if (items.length <= INJECTION_SAMPLE) return items;
  return Array.from({ length: INJECTION_SAMPLE }, (_, i) => items[Math.floor((i * items.length) / INJECTION_SAMPLE)]);
}

// The `missed` findings still in state/memory-missed.md from the OPEN_FINDING_DAYS days before
// `dateStr`, in the shape findingLines writes them: { id, date, quote, routed_to, subject }.
export function openFindings(cfg, dateStr) {
  let text = '';
  try { text = readFileSync(cfg.missed, 'utf8'); } catch { return []; }
  const from = localDateStr(dayStart(dateStr, -OPEN_FINDING_DAYS));
  const out = [];
  let date = null;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const head = /^## (\d{4}-\d{2}-\d{2})\s*$/.exec(lines[i]);
    if (head) { date = head[1]; continue; }
    const m = /^- missed \[(e-[0-9A-Za-z-]+)\] "(.*)"\s*$/.exec(lines[i]);
    if (!m || !date || date < from || date >= dateStr) continue;
    const dest = /^\s+→ (\S+) \(subject ([a-z0-9][a-z0-9-]*)\)\s*$/.exec(lines[i + 1] || '');
    out.push({ id: m[1], date, quote: m[2], routed_to: dest ? dest[1] : null, subject: dest ? dest[2] : null });
  }
  return out;
}

export function prepare(dateStr, { env = process.env } = {}) {
  const cfg = config(env);
  const now = cfg.now();
  const win = windowFor(dateStr, now);
  const bundle = {
    schema: SCHEMA,
    date: dateStr,
    prepared_at: localIso(now),
    window: { since: localIso(win.since), until: localIso(win.until) },
    rounds: dayRounds(cfg, dateStr),
    saves: daySaves(cfg, win),
    governing: [
      ...governingCommits(cfg.repoDir, win, (p) => REPO_GOVERNING.some((re) => re.test(p)), '', 'nova'),
    ],
    notes: activeNotes(cfg),
    open_findings: openFindings(cfg, dateStr),
  };
  bundle.injections = injectionSample(cfg, dateStr, bundle.rounds, new Set(bundle.notes.map((n) => n.slug)));
  // Split the rounds into parts within the budget, in order.
  const parts = [];
  let cur = [];
  let size = 0;
  for (const r of bundle.rounds) {
    const n = JSON.stringify(r).length;
    if (cur.length && size + n > PART_BUDGET_CHARS) { parts.push(cur); cur = []; size = 0; }
    cur.push(r);
    size += n;
  }
  if (cur.length) parts.push(cur);
  bundle.parts = parts.length;
  mkdirSync(cfg.stateDir, { recursive: true });
  for (const f of cfg.scratch(dateStr)) { try { unlinkSync(f); } catch { /* gone */ } }
  const path = cfg.prepared(dateStr);
  writeAtomic(path, JSON.stringify(bundle, null, 1) + '\n');
  const { saves, governing, notes, open_findings: openList } = bundle;
  const partPaths = parts.map((rounds, i) => {
    const p = cfg.part(dateStr, i + 1);
    // Each part carries the sampled pushes its own rounds brought, so the judge reads the round.
    const ids = new Set(rounds.map((r) => r.id));
    const injections = bundle.injections.filter((s) => ids.has(s.id));
    writeAtomic(p, JSON.stringify({ schema: SCHEMA, date: dateStr, part: i + 1, parts: parts.length, rounds, saves, governing, notes, open_findings: openList, injections }, null, 1) + '\n');
    return p;
  });
  return { bundle, path, partPaths };
}

// ---------------------------------------------------------------------------
// record: code validates.
// ---------------------------------------------------------------------------

function normalised(text) {
  return ` ${tokens(text).join(' ')} `;
}

function wordCount(s) {
  const t = oneLine(s);
  return t ? t.split(' ').length : 0;
}

// One verdict row against the bundle. Returns { row } or { reason }.
export function checkRow(row, ctx) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return { reason: 'bad-row' };
  const round = typeof row.id === 'string' ? ctx.rounds.get(row.id) : undefined;
  if (!round) return { reason: 'unknown-id' };
  if (!VERDICTS.includes(row.verdict)) return { reason: 'bad-verdict' };
  const v = row.verdict;
  const quote = row.quote === null || row.quote === undefined ? null : row.quote;
  if (quote !== null && typeof quote !== 'string') return { reason: 'bad-quote' };
  if (v !== 'one-off' || quote) {
    if (!quote || !quote.trim()) return { reason: 'no-quote' };
    const n = wordCount(quote);
    if (n < MIN_RULING_WORDS || n > MAX_RULING_WORDS || oneLine(quote).length > MAX_RULING_CHARS) return { reason: 'quote-length' };
    if (tokens(quote).length === 0 || !normalised(round.owner).includes(normalised(quote))) return { reason: 'quote-not-found' };
  }
  const slug = row.slug === undefined ? null : row.slug;
  if (slug !== null && (typeof slug !== 'string' || !ctx.slugs.has(slug))) return { reason: 'unknown-slug' };
  const routed = row.routed_to === undefined ? null : row.routed_to;
  if (routed !== null && (typeof routed !== 'string' || !(routed === 'memory' || isPathRef(routed)))) return { reason: 'bad-routed-to' };
  const subject = row.subject === undefined ? null : row.subject;
  if (subject !== null && (typeof subject !== 'string' || !isSlug(subject))) return { reason: 'bad-subject' };
  const repeatOf = row.repeat_of === undefined ? null : row.repeat_of;
  if (repeatOf !== null) {
    // A restated open finding had no note to retrieve, so it names none: with a slug it would be
    // counted a save miss and reported as a retrieval miss.
    if (v !== 'repeat' || typeof repeatOf !== 'string' || slug !== null) return { reason: 'bad-repeat-of' };
    if (!ctx.openFindings.has(repeatOf)) return { reason: 'unknown-finding' };
  }
  if (NEEDS_SLUG.has(v) && !slug) return { reason: 'needs-slug' };
  if (v === 'repeat' && !slug && !repeatOf && (!routed || routed === 'memory')) return { reason: 'needs-slug' };
  if (v === 'contradicts' && !slug && (!routed || routed === 'memory')) return { reason: 'needs-slug' };
  if (v === 'missed' && (!routed || !subject)) return { reason: 'needs-destination' };
  return { row: { id: row.id, verdict: v, quote: quote ? oneLine(quote) : null, slug, routed_to: routed, subject, repeat_of: repeatOf } };
}

function findingLines(r) {
  const q = r.quote.replace(/"/g, "'");
  const head = `- ${r.verdict} [${r.id}] "${q}"`;
  const link = r.slug ? `[${r.slug}](${r.slug}.md)` : null;
  const file = r.routed_to && r.routed_to !== 'memory' ? r.routed_to : null;
  if (r.verdict === 'missed') return [head, `  → ${r.routed_to} (subject ${r.subject})`];
  if (r.verdict === 'repeat') {
    if (link) return [head, `  → sharpen ${link}${file ? `, or route it to ${file}` : ''}`];
    if (r.repeat_of) return [head, `  → still unsaved since [${r.repeat_of}]: save it now → ${r.routed_to || 'memory'}${r.subject ? ` (subject ${r.subject})` : ''}`];
    return [head, `  → ${file} held it and it still missed: sharpen it there, or save a note routed to it`];
  }
  // contradicts
  if (link && file) return [head, `  → supersede ${link}, or fix ${file}`];
  return [head, link ? `  → supersede ${link}` : `  → fix ${file}`];
}

const MISSED_HEADER = [
  '# Missed saves',
  '',
  "The nightly detector's findings for you (procedures/memory-consolidate.md). Save each one",
  'through /remember, citing its id as `episode`, then run `node state/hooks/detect.mjs consumed`.',
  'Nothing here goes to the owner.',
  '',
].join('\n');

// The verdict ledger's rows (a torn line is skipped, never fatal). retain.mjs reads it through this.
export function readLedger(stateDir) {
  return readJsonl(detectFiles(stateDir).ledger).filter((r) => typeof r.date === 'string');
}

const logEvent = (cfg, type, fields) => writeEvent(cfg.stateDir, type, fields, cfg.now());
const writeAtomic = atomicWrite;

class Refusal extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

function readVerdicts(arg, dateStr) {
  let text;
  try { text = readFileSync(arg, 'utf8'); } catch {
    throw new Refusal(1, `cannot read the verdicts file ${arg}`);
  }
  let data;
  try { data = JSON.parse(text); } catch { throw new Refusal(1, 'the verdicts file is not JSON'); }
  if (!data || typeof data !== 'object' || !Array.isArray(data.verdicts)) throw new Refusal(1, 'the verdicts file has no verdicts list');
  if (data.date !== dateStr) throw new Refusal(1, `the verdicts are for ${data.date}, not ${dateStr}`);
  return { verdicts: data.verdicts, injections: Array.isArray(data.injections) ? data.injections : [] };
}

// One injection label against the day's sample. Returns { key, label } or { reason }.
function checkLabel(raw, sample) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !INJECTION_LABELS.includes(raw.label)) return { reason: 'bad-injection-label' };
  const key = `${raw.id} ${raw.slug}`;
  if (typeof raw.id !== 'string' || typeof raw.slug !== 'string' || !sample.has(key)) return { reason: 'unknown-injection' };
  return { key, label: raw.label };
}

export function record(dateStr, { env = process.env } = {}) {
  const cfg = config(env);
  let bundle;
  try { bundle = JSON.parse(readFileSync(cfg.prepared(dateStr), 'utf8')); } catch {
    throw new Refusal(1, `nothing prepared for ${dateStr}: run prepare first`);
  }
  if (!bundle || bundle.date !== dateStr || !Array.isArray(bundle.rounds)) throw new Refusal(1, `the prepared file for ${dateStr} is malformed`);
  if (readLedger(cfg.stateDir).some((r) => r.date === dateStr)) throw new Refusal(3, `${dateStr} is already recorded`);
  const parts = Number.isInteger(bundle.parts) ? bundle.parts : 0;
  if (bundle.rounds.length && parts < 1) throw new Refusal(1, `the prepared file for ${dateStr} is malformed`);
  const rows = [];
  const labels = [];
  for (let n = 1; n <= parts; n++) {
    const p = cfg.verdicts(dateStr, n);
    if (!existsSync(p)) throw new Refusal(1, `part ${n} of ${parts} for ${dateStr} has no verdicts file`);
    const v = readVerdicts(p, dateStr);
    rows.push(...v.verdicts);
    labels.push(...v.injections);
  }

  const ctx = {
    rounds: new Map(bundle.rounds.map((r) => [r.id, r])),
    slugs: new Set((bundle.notes || []).map((n) => n.slug)),
    openFindings: new Set((Array.isArray(bundle.open_findings) ? bundle.open_findings : []).map((f) => f && f.id).filter(Boolean)),
  };
  const accepted = [];
  const seen = new Set();
  const rejected = [];
  for (const raw of rows) {
    const res = checkRow(raw, ctx);
    if (res.reason) { rejected.push(res.reason); continue; }
    const key = `${res.row.id}\u0000${res.row.verdict}\u0000${normalised(res.row.quote || '')}`;
    if (seen.has(key)) { rejected.push('duplicate'); continue; }
    seen.add(key);
    accepted.push(res.row);
  }
  // The judge's labels on the sampled pushes: counted, never kept by id or slug.
  const sample = new Set((Array.isArray(bundle.injections) ? bundle.injections : []).map((s) => `${s.id} ${s.slug}`));
  const injections = Object.fromEntries(INJECTION_LABELS.map((l) => [l, 0]));
  const labelled = new Set();
  for (const raw of labels) {
    const res = checkLabel(raw, sample);
    if (res.reason) { rejected.push(res.reason); continue; }
    if (labelled.has(res.key)) { rejected.push('duplicate'); continue; }
    labelled.add(res.key);
    injections[res.label]++;
  }

  // Each accepted ruling counts once; a round with no ruling, however its rows read, is a one-off.
  // A repeat of an open finding (`repeat_of`) restated a ruling no note held, so it is a save miss
  // repeated, counted apart from `repeat` (a retrieval miss) by class alone.
  const counts = Object.fromEntries(VERDICTS.map((v) => [v, 0]));
  let saveRepeats = 0;
  const ruled = new Set();
  for (const r of accepted) {
    if (r.verdict === 'one-off') continue;
    if (r.verdict === 'repeat' && r.repeat_of) saveRepeats++;
    else counts[r.verdict]++;
    ruled.add(r.id);
  }
  for (const id of ctx.rounds.keys()) if (!ruled.has(id)) counts['one-off']++;

  const findings = accepted.filter((r) => FOR_NOVA.has(r.verdict));
  const now = cfg.now();
  mkdirSync(cfg.stateDir, { recursive: true });
  for (const reason of rejected) logEvent(cfg, 'detect-reject', { reason, date: dateStr });
  if (findings.length) {
    let prior = '';
    try { prior = readFileSync(cfg.missed, 'utf8'); } catch { /* new list */ }
    const head = prior.trim() ? (prior.endsWith('\n') ? prior : `${prior}\n`) : `${MISSED_HEADER}\n`;
    const section = [`## ${dateStr}`, '', ...findings.flatMap(findingLines), ''].join('\n');
    writeAtomic(cfg.missed, `${head}${head.endsWith('\n\n') ? '' : '\n'}${section}`);
  }
  const row = {
    date: dateStr,
    processed_at: localIso(now),
    // Nothing to deliver is delivered.
    delivered_at: findings.length ? null : localIso(now),
    rounds: ctx.rounds.size,
    verdicts: counts,
    save_repeats: saveRepeats,
    injections,
    rejected: rejected.length,
  };
  appendFileSync(cfg.ledger, JSON.stringify(row) + '\n', 'utf8');
  for (const p of cfg.scratch(dateStr)) { try { unlinkSync(p); } catch { /* absent */ } }
  return { row, findings: findings.length, rejected };
}

// ---------------------------------------------------------------------------
// consumed and pending.
// ---------------------------------------------------------------------------

export function consumed({ env = process.env } = {}) {
  const cfg = config(env);
  let text = '';
  try { text = readFileSync(cfg.missed, 'utf8'); } catch { return { sections: 0 }; }
  const dates = new Set([...text.matchAll(/^## (\d{4}-\d{2}-\d{2})\s*$/gm)].map((m) => m[1]));
  writeAtomic(cfg.missed, '');
  if (dates.size && existsSync(cfg.ledger)) {
    const stamp = localIso(cfg.now());
    const lines = readFileSync(cfg.ledger, 'utf8').split('\n').filter((l) => l.trim());
    const out = lines.map((l) => {
      let r;
      try { r = JSON.parse(l); } catch { return l; }
      if (r && dates.has(r.date) && !r.delivered_at) { r.delivered_at = stamp; return JSON.stringify(r); }
      return l;
    });
    writeAtomic(cfg.ledger, out.join('\n') + '\n');
  }
  return { sections: dates.size };
}

export function pending(dateStr, catchUp = 0, { env = process.env } = {}) {
  const cfg = config(env);
  const ledger = readLedger(cfg.stateDir).filter((r) => isDate(r.date));
  const done = new Set(ledger.map((r) => r.date));
  const first = ledger.map((r) => r.date).sort()[0] || null;
  let files = [];
  try { files = readdirSync(cfg.episodicDir); } catch { /* no episodes */ }
  const out = [];
  for (let k = Math.max(0, Math.floor(catchUp)); k >= 1; k--) {
    const d = localDateStr(dayStart(dateStr, -k));
    if (!first || d < first || done.has(d)) continue;
    if (files.some((f) => f.startsWith(d) && f.endsWith('.md'))) out.push(d);
  }
  if (!done.has(dateStr)) out.push(dateStr);
  return out;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const out = { cmd: argv[0] || null, date: null, catchUp: 0, bad: null };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--date') out.date = argv[++i] || null;
    else if (a === '--catch-up') out.catchUp = Number(argv[++i]);
    else out.bad = a;
  }
  return out;
}

function main(argv) {
  const refused = assertNoLiveOverrides('detect');
  if (refused) { console.log(refused); return 3; }
  const a = parseArgs(argv);
  if (a.bad) { console.log(`detect: unknown argument ${a.bad}`); return 1; }
  const needsDate = ['prepare', 'record', 'pending'].includes(a.cmd);
  if (needsDate && !isDate(a.date)) { console.log('detect: --date YYYY-MM-DD is required'); return 1; }
  try {
    if (a.cmd === 'prepare') {
      const { bundle, partPaths } = prepare(a.date);
      console.log(`detect: prepared ${a.date}: ${bundle.rounds.length} round(s) in ${bundle.parts} part(s), ` +
        `${bundle.saves.length} save(s), ${bundle.governing.length} governing commit(s), ${bundle.notes.length} active note(s)`);
      for (const p of partPaths) console.log(`part: ${p}`);
      return 0;
    }
    if (a.cmd === 'record') {
      const { row, findings } = record(a.date);
      const counts = [...VERDICTS.map((v) => `${v} ${row.verdicts[v]}`), `save-repeat ${row.save_repeats}`].join(', ');
      console.log(`detect: recorded ${a.date}: ${row.rounds} round(s); ${counts}; ${row.rejected} rejected; ${findings} finding(s) for Nova`);
      return 0;
    }
    if (a.cmd === 'consumed') {
      const { sections } = consumed();
      console.log(`detect: consumed ${sections} section(s)`);
      return 0;
    }
    if (a.cmd === 'pending') {
      if (!Number.isFinite(a.catchUp) || a.catchUp < 0) { console.log('detect: --catch-up takes a number of days'); return 1; }
      for (const d of pending(a.date, a.catchUp)) console.log(d);
      return 0;
    }
  } catch (err) {
    if (err instanceof Refusal) { console.log(`detect: ${err.code === 3 ? 'refused' : 'NOT recorded'}: ${err.message}`); return err.code; }
    throw err;
  }
  console.log('detect: usage: detect.mjs prepare|record|consumed|pending (see the header)');
  return 1;
}

if (IS_ENTRYPOINT) {
  try {
    process.exit(main(process.argv.slice(2)));
  } catch (err) {
    console.log(`detect unavailable: ${err && err.message ? err.message : String(err)}`);
    process.exit(0);
  }
}
