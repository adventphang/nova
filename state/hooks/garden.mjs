#!/usr/bin/env node
// garden.mjs — the gardener's code jobs (formats §12.3).
//
// Memory stays clean without anyone tidying it by hand. Each night, after the detector, this
// looks over every note and does what code alone can decide. It never authors or rewords a rule.
//
//   node state/hooks/garden.mjs --date D [--dry-run]
//
// CHANGES, sent as itemised ops to `apply.mjs --garden` (the only writer; one commit per run):
//   EXPIRE    an active note past its own `valid_until` (by the clock's day, as push reads it) is
//             marked `expired`, never deleted. A pinned note or the owner's ruling expires only this
//             way, by an end date of its own.
//   STRIP     provenance boilerplate ("Owner ruling 2026-03-02 (Telegram 1234): ") is cut from the
//             head of a description, which is the note's hook and its core line.
//   FIX_LINK  a `[[slug]]` or `](slug.md)` link to a note that was renamed in the store's history
//             is pointed at the new name.
// FLAGS, in state/memory-garden.md (rewritten each run; Nova reads it at boot and in the morning
// brief, and the Night loop reads `Contradicts a file`):
//   Review due           an active note past its `review_after`.
//   Links                a link to a note that doesn't exist and was never renamed (a link to a
//                        procedure or skill by that name, or inside code, is fine).
//   Contradicts a file   the note's `routed_to` file changed after the note was saved, at a line
//                        on the note's subject, and that line says something different.
//   Route a ruling to its file
//                        a ruling of the owner's on the rulings sheet (RULINGS.md) whose `routed_to`
//                        file in Nova's repo doesn't hold it yet. The sheet is resident in every
//                        session, and Nova can't retire the owner's ruling, so the file fix is its
//                        way off: once a merged commit there holds it, the retire queue takes it.
//   Core budget          core rulings or commitments the rebuild leaves out of MEMORY.md because
//                        core is over its budget (memory-core.mjs): a ruling then goes on the
//                        rulings sheet, a commitment to push.
//   Rulings sheet budget rulings the sheet leaves out because it is over its own budget; push
//                        carries them.
//   Contradicts a note,  written by record-merges, below; the code jobs' run leaves them out.
//   Ask the owner
// RETIRE QUEUE: when a commit on `main` of Nova's repo, later than the note's last update, made
//   the note's `routed_to` file hold its rule, one row is appended to
//   state/memory-retire-queue.jsonl (`{date, note, reason, superseded_by_commit}`).
//   The consolidation's retire step applies it through `apply.mjs --deltas`, which checks it all
//   again. The reason names the file and the rule, so the retirement commit shows where the rule
//   now lives. Files govern, so the owner's rulings are queued too (retiring marks the note
//   superseded and keeps it in git); a pinned note is never queued.
//
// MODEL PROPOSALS. Code groups, a model proposes, code validates:
//   node state/hooks/garden.mjs prepare-merges --date D
//       Writes state/.memory-garden.<D>.json and its parts, .memory-garden.<D>.part-<n>.json: the
//       active notes grouped by `subject` (memory-merge.mjs candidateGroups), a group per
//       subject with two or more notes. Notes with different subjects are never in one group. Each
//       part holds at most MERGE_PART_BUDGET_CHARS of groups, each body cut to MERGE_BODY_CAP, so
//       one judgement takes a bounded time; a group too big for a part is cut into chunks.
//   (the model) procedures/memory-consolidate.md has a subagent read each part and write
//       .memory-garden.<D>.part-<n>.proposals.json: MERGE {keep, retire, description?, body?} for
//       near-duplicates, SUPERSEDE {old, new} for a contradiction. The model decides whether two
//       notes conflict; code decides which is newer.
//   node state/hooks/garden.mjs record-merges --date D [--dry-run]
//       Checks each proposal: the two notes were shown together (same part, same group), then
//       memory-merge.mjs pairOp (both exist, active, same subject, the influence cap, the newer
//       ruling stays, nothing lost). A failing proposal is printed `REJECTED …` and skipped. A newer
//       ruling of the owner's supersedes the older silently, at any age. Two of the owner's rulings code cannot
//       order change nothing: the pair goes to `Ask the owner` in state/memory-garden.md, for Nova to
//       raise, when both are under 14 days old, and to `Contradicts a note` otherwise. The rest
//       go to `apply.mjs --garden` as ops, which checks each again and writes them in one
//       `memory-garden:` commit. The model never writes a note. Exit 1, nothing written, when the
//       night isn't prepared or a part has no readable proposals file.
//
// "Holds" and "says something different" are decided by the save-time source check
// (memory-source-check.mjs `fileHits`), so one matcher serves both. A hit line in the file, read
// with the next non-blank one, holds the rule when it carries at least GOVERNS_COVERAGE of the
// rule's key terms and the same polarity (both negated, or neither). A weaker hit, on a line
// committed after the note, is a contradiction for the Night loop to judge. A hit on a line that
// predates the note, or isn't committed on `main`, decides nothing.
//
// Exit codes: 0 done; 1 bad arguments; 3 refused (a test override against the live store). An
// unexpected error prints `garden unavailable: <reason>` and exits 0, so the night never wedges;
// the procedure treats that line as a failure.
//
// Env (formats §1.2, resolved by memory-env.mjs; tests only): NOVA_STORE, NOVA_STATE_DIR,
//   NOVA_REPO_DIR, NOVA_NOW, NOVA_NO_COMMIT (passed through to the applier). In the live store every override that apply.mjs
//   refuses is refused here too.
//
// Node built-ins only. British English in prose and comments; American English in identifiers.

import { readdirSync, readFileSync, appendFileSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import {
  parseNote, isIsoDate, oneLine, noteLinks, PROVENANCE_PREFIX, stripProvenancePrefix, readStore,
} from './memory-notes.mjs';
import {
  coreOverflow, rulingsSlugs, rulingsOverflow, CORE_MAX_LINES, CORE_MAX_TOKENS, RULINGS_MAX_LINES, RULINGS_MAX_TOKENS,
} from './memory-core.mjs';
import { fileHits } from './memory-source-check.mjs';
import { memoryEnv, assertNoLiveOverrides, localDate } from './memory-env.mjs';
import { atomicWrite, logEvent as writeEvent } from './memory-io.mjs';
import { git as runGit, commitOnMain, commitPostdatesNote } from './memory-git.mjs';
import { candidateGroups, pairOp, pairSlugs, PAIR_OPS, storeCommitTime, ruledOn } from './memory-merge.mjs';

const IS_ENTRYPOINT =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

const HERE = import.meta.dirname;

// The share of a rule's key terms a file line must hold to govern it.
export const GOVERNS_COVERAGE = 0.8;
const NEGATION_RE = /\b(?:never|not|no|none|nothing|without|avoid|cannot)\b|n['’]t\b/i;
const SUBCOMMANDS = ['prepare-merges', 'record-merges'];

function config(env = process.env) {
  const e = memoryEnv(env);
  return {
    store: e.store,
    live: e.live,
    stateDir: e.stateDir,
    repoDir: e.repoDir,
    now: e.now,
    flagsFile: join(e.stateDir, 'memory-garden.md'),
    queueFile: join(e.stateDir, 'memory-retire-queue.jsonl'),
    sourceCache: {},
  };
}

function git(dir, ...args) {
  const r = runGit(dir, args);
  return r.ok ? r.stdout : null;
}

// ---------------------------------------------------------------------------
// The store
// ---------------------------------------------------------------------------

// The store's notes (memory-notes.mjs readStore, the one reader), each meta carrying its slug.
function listNotes(store) {
  return readStore(store).map((n) => ({ slug: n.slug, raw: n.raw, meta: { ...n.meta, slug: n.slug } }));
}

// Renames in the store's history, old slug -> newest name. Empty when the store isn't a repo.
function renames(store) {
  const out = new Map();
  const log = git(store, 'log', '--format=', '--name-status', '-M', '--diff-filter=R');
  for (const line of (log || '').split(/\r?\n/)) {
    const m = line.match(/^R\d*\t([a-z0-9][a-z0-9-]*)\.md\t([a-z0-9][a-z0-9-]*)\.md$/);
    if (m && !out.has(m[1])) out.set(m[1], m[2]); // newest first
  }
  return out;
}

// What a `[[slug]]` may name besides a note: a procedure or a skill. A link to one of those is
// not dangling.
function otherTargets(cfg) {
  const out = new Set();
  const add = (dir, re) => {
    let names = [];
    try { names = readdirSync(dir, { recursive: true }); } catch { return; }
    for (const n of names) { const m = String(n).replaceAll('\\', '/').match(re); if (m) out.add(m[1]); }
  };
  add(join(cfg.repoDir, 'procedures'), /(?:^|\/)([a-z0-9][a-z0-9-]*)\.md$/);
  add(join(cfg.repoDir, '.claude', 'skills'), /^([a-z0-9][a-z0-9-]*)\/SKILL\.md$/);
  return out;
}

function renamedTo(slug, map, exists) {
  const seen = new Set([slug]);
  let cur = slug;
  while (map.has(cur)) {
    cur = map.get(cur);
    if (seen.has(cur)) return null;
    seen.add(cur);
  }
  return cur !== slug && exists(cur) ? cur : null;
}

// ---------------------------------------------------------------------------
// Governing files
// ---------------------------------------------------------------------------

// The commit that last changed line `n` of `ref` in Nova's checkout: { sha, iso }, or null when the
// line isn't committed or git can't say.
function blameLine(repoDir, ref, n) {
  const out = git(repoDir, 'blame', '--porcelain', '-L', `${n},${n}`, '--', ref);
  if (!out) return null;
  const sha = (out.match(/^([0-9a-f]{40}) /) || [])[1];
  const time = Number((out.match(/^committer-time (\d+)$/m) || [])[1]);
  if (!sha || /^0+$/.test(sha) || !Number.isFinite(time)) return null;
  return { sha, iso: new Date(time * 1000).toISOString() };
}

// What a note's governing file says about its rule: { governs: hit } when a line committed on
// main after the note holds the rule, { differs: hit } when such a line is on the rule and says
// something else, or {} when the file decides nothing.
function governingVerdict(note, cfg) {
  const m = note.meta;
  const file = m.routed_to;
  const lines = new Map();
  const fileLines = (ref) => {
    if (!lines.has(ref)) {
      let text = '';
      try { text = readFileSync(join(cfg.repoDir, ref), 'utf8'); } catch { /* none */ }
      lines.set(ref, text.split(/\r?\n/));
    }
    return lines.get(ref);
  };
  const hits = fileHits({
    rule: m.description,
    fields: { subject: m.subject, description: m.description, ruling: null, applies_to: [], routed_to: file },
    file,
    roots: { repoDir: cfg.repoDir },
    cache: cfg.sourceCache,
  });
  let differs = null;
  for (const h of hits) {
    const text = fileLines(h.ref);
    // The hit's line and, when it isn't blank, the next one, as the source check reads them.
    const window = [h.line, ...(h.line < text.length && text[h.line].trim() !== '' ? [h.line + 1] : [])];
    const commits = window.map((n) => blameLine(cfg.repoDir, h.ref, n)).filter(Boolean)
      .filter((c) => commitOnMain(cfg.repoDir, c.sha, { dated: false }).ok)
      .sort((a, b) => (a.iso < b.iso ? 1 : -1));
    const commit = commits[0];
    if (!commit) continue;
    if (!commitPostdatesNote({ ok: true, date: commit.iso.slice(0, 10), iso: commit.iso }, m.updated)) continue;
    const said = window.map((n) => text[n - 1] || '').join(' ');
    const hit = { ref: h.ref, line: h.line, commit: commit.sha };
    const holds = h.shared.length / h.of >= GOVERNS_COVERAGE && NEGATION_RE.test(m.description || '') === NEGATION_RE.test(said);
    if (holds) return { governs: hit };
    if (!differs) differs = hit;
  }
  return differs ? { differs } : {};
}

const routedToRepo = (m) => typeof m.routed_to === 'string' && m.routed_to !== 'memory';

function readQueueKeys(path) {
  const keys = new Set();
  let txt = '';
  try { txt = readFileSync(path, 'utf8'); } catch { return keys; }
  for (const line of txt.split('\n')) {
    try { const r = JSON.parse(line); if (r && r.note && r.superseded_by_commit) keys.add(`${r.note}@${r.superseded_by_commit}`); } catch { /* skip */ }
  }
  return keys;
}

// ---------------------------------------------------------------------------
// The plan: ops, flags and retire-queue rows, from the note set as it stands
// ---------------------------------------------------------------------------

const link = (slug) => `[${slug}](${slug}.md)`;

export function planGarden(notes, { today, date, renameMap = new Map(), elsewhere = new Set(), cfg }) {
  const ops = [];
  const sections = { review: [], links: [], contradicts: [], route: [], core: [], sheet: [], notes: [], ask: [] };
  const rows = [];
  const exists = (slug) => notes.some((n) => n.slug === slug);
  const active = notes.filter((n) => n.meta.status === 'active');

  // Expiry first: an expiring note gets no other op and no flag.
  const expiring = new Set();
  for (const n of active) {
    if (isIsoDate(n.meta.valid_until) && n.meta.valid_until < today) {
      ops.push({ op: 'EXPIRE', slug: n.slug });
      expiring.add(n.slug);
    }
  }
  const live = active.filter((n) => !expiring.has(n.slug));

  for (const n of live) {
    const m = n.meta;
    const desc = oneLine(m.description);
    if (PROVENANCE_PREFIX.test(desc) && stripProvenancePrefix(desc)) {
      ops.push({ op: 'STRIP', slug: n.slug, description: stripProvenancePrefix(desc) });
    }
    for (const target of noteLinks(n.raw)) {
      if (target === n.slug || exists(target) || elsewhere.has(target)) continue;
      const to = renamedTo(target, renameMap, exists);
      if (to) ops.push({ op: 'FIX_LINK', slug: n.slug, from: target, to });
      else sections.links.push(`- ${link(n.slug)} links to [[${target}]], which doesn't exist`);
    }
    if (isIsoDate(m.review_after) && m.review_after < today) {
      sections.review.push(`- ${link(n.slug)} review was due ${m.review_after} (${m.kind}, ${m.provenance})`);
    }
  }

  // The note set as the ops leave it, for the budgets and the rulings sheet.
  const after = notes.map((n) => (expiring.has(n.slug) ? { ...n.meta, status: 'expired', slug: n.slug } : { ...n.meta, slug: n.slug }));
  const onSheet = rulingsSlugs(after);

  // Governing files: a governed duplicate goes to the retire queue; a file that now says
  // something different is flagged for the Night loop; a ruling on the sheet whose file doesn't
  // hold it yet is listed for routing.
  const queued = readQueueKeys(cfg.queueFile);
  for (const n of live) {
    if (!routedToRepo(n.meta)) continue;
    const v = governingVerdict(n, cfg);
    if (!v.governs && onSheet.has(n.slug)) sections.route.push(`- ${link(n.slug)} → ${n.meta.routed_to}`);
    if (v.governs) {
      if (n.meta.pinned === true) continue;
      if (queued.has(`${n.slug}@${v.governs.commit}`)) continue;
      const reason = `garden: ${n.meta.routed_to} now holds the rule, at ${v.governs.ref}:${v.governs.line}: ${oneLine(n.meta.description)}`;
      rows.push({ date, note: n.slug, reason, superseded_by_commit: v.governs.commit });
    } else if (v.differs) {
      sections.contradicts.push(`- ${link(n.slug)} → ${v.differs.ref}:${v.differs.line} (changed in ${v.differs.commit.slice(0, 7)}, after the note)`);
    }
  }

  // Core budget, over the note set as the ops leave it: a ruling left out goes on the sheet, a
  // commitment to push. Then the sheet's own budget.
  const kindOf = new Map(after.map((m) => [m.slug, m.kind]));
  for (const slug of coreOverflow(after)) {
    const where = kindOf.get(slug) === 'commitment' ? 'push carries it' : 'the rulings sheet (RULINGS.md) carries it';
    sections.core.push(`- ${link(slug)} is left out of MEMORY.md, so ${where}`);
  }
  for (const slug of rulingsOverflow(after)) {
    sections.sheet.push(`- ${link(slug)} is left out of RULINGS.md, so push carries it`);
  }
  return { ops, sections, rows };
}

const SECTIONS = [
  ['review', 'Review due', 'Each note is past its review date. Save it again through /remember if it still holds, or retire it.'],
  ['links', 'Links', 'Each link names a note that does not exist and was never renamed. Save the note again without it, or point it at the right note.'],
  ['contradicts', 'Contradicts a file', "The note's governing file changed after the note and now says something different there. The Night loop decides: supersede the note, or fix the file."],
  ['route', 'Route a ruling to its file', "Each of the owner's rulings below is on the rulings sheet, and the file it names doesn't hold it yet. Put the rule in that file; once a merged commit there holds it, the retire queue takes the note off the sheet. A file in the guarded set (the gate section of CLAUDE.md, APPROVALS.md, EXCLUSIONS.md, the gate guard and its wiring) is a Door: draft the change as a Gate item for the owner and edit it only after their yes."],
  ['core', 'Core budget', `Core is over its budget (${CORE_MAX_LINES} lines, ${CORE_MAX_TOKENS.toLocaleString('en-GB')} tokens), so these are left out. Move a core note to another kind.`],
  ['sheet', 'Rulings sheet budget', `The rulings sheet is over its budget (${RULINGS_MAX_LINES} lines, ${RULINGS_MAX_TOKENS.toLocaleString('en-GB')} tokens), so its oldest rulings are left out. Route rulings to their files (above) to make room.`],
  ['notes', 'Contradicts a note', "Each line is two of the owner's rulings that disagree, saved too close together for code to tell which came last, so both stand. When one bears on your work, ask the owner which holds, and save their answer through /remember, with `supersedes` naming the note it replaces."],
  ['ask', 'Ask the owner', "Each line is two of the owner's recent rulings that disagree, saved too close together for code to tell which came last, so neither was changed. Ask the owner which holds, then save their answer through /remember, with `supersedes` naming the note it replaces."],
];

export function renderFlags(date, sections) {
  const parts = [];
  for (const [key, title, intro] of SECTIONS) {
    if (!sections[key].length) continue;
    parts.push(`## ${title}`, '', intro, '', ...sections[key], '');
  }
  if (!parts.length) return '';
  return [flagsHeader(date), ...parts].join('\n');
}

const flagsHeader = (date) => [`# Memory garden, ${date}`, '', 'The gardener\'s flags. Each holds while its cause does: this file is rewritten every night.', ''].join('\n');

// ---------------------------------------------------------------------------
// Model proposals: prepare-merges (code groups) and record-merges (code validates)
// ---------------------------------------------------------------------------

// One judgement's groups, in characters of JSON, as the detector bounds its parts (§12.2). A note's
// body reaches the model cut to MERGE_BODY_CAP characters.
export const MERGE_PART_BUDGET_CHARS = 60000;
export const MERGE_BODY_CAP = 1500;
const MERGE_SCHEMA = 1;

const mergeFiles = (cfg, date) => ({
  index: join(cfg.stateDir, `.memory-garden.${date}.json`),
  part: (n) => join(cfg.stateDir, `.memory-garden.${date}.part-${n}.json`),
  proposals: (n) => join(cfg.stateDir, `.memory-garden.${date}.part-${n}.proposals.json`),
  scratch: () => {
    let names = [];
    try { names = readdirSync(cfg.stateDir); } catch { /* none */ }
    return names.filter((f) => f === `.memory-garden.${date}.json` || f.startsWith(`.memory-garden.${date}.part-`)).map((f) => join(cfg.stateDir, f));
  },
});

function forModel(n) {
  const m = n.meta;
  const { body } = parseNote(n.raw);
  const b = String(body || '').trim();
  return {
    slug: n.slug, kind: m.kind, provenance: m.provenance, pinned: m.pinned === true, updated: m.updated, ruled_at: m.ruled_at,
    description: m.description, ruling: m.ruling,
    body: b.length <= MERGE_BODY_CAP ? b : `${b.slice(0, MERGE_BODY_CAP)}…`,
  };
}

// The groups, packed into parts within the budget. A group too big for one part is cut into
// consecutive chunks; a chunk is still one subject.
export function packGroups(groups, budget = MERGE_PART_BUDGET_CHARS) {
  const chunks = [];
  for (const g of groups) {
    let cur = [];
    let size = 0;
    for (const n of g.notes) {
      const len = JSON.stringify(n).length;
      if (cur.length >= 2 && size + len > budget) { chunks.push({ subject: g.subject, notes: cur }); cur = []; size = 0; }
      cur.push(n);
      size += len;
    }
    if (cur.length >= 2) chunks.push({ subject: g.subject, notes: cur });
    else if (cur.length === 1 && chunks.length && chunks[chunks.length - 1].subject === g.subject) chunks[chunks.length - 1].notes.push(cur[0]);
  }
  const parts = [];
  let part = [];
  let size = 0;
  for (const c of chunks) {
    const len = JSON.stringify(c).length;
    if (part.length && size + len > budget) { parts.push(part); part = []; size = 0; }
    part.push(c);
    size += len;
  }
  if (part.length) parts.push(part);
  return parts;
}

function prepareMerges(cfg, date) {
  const notes = listNotes(cfg.store);
  const groups = candidateGroups(notes).map((g) => ({ subject: g.subject, notes: g.notes.map(forModel) }));
  const parts = packGroups(groups);
  const files = mergeFiles(cfg, date);
  mkdirSync(cfg.stateDir, { recursive: true });
  for (const f of files.scratch()) { try { unlinkSync(f); } catch { /* gone */ } }
  atomicWrite(files.index, JSON.stringify({ schema: MERGE_SCHEMA, date, parts: parts.length }) + '\n');
  const paths = parts.map((p, i) => {
    const path = files.part(i + 1);
    atomicWrite(path, JSON.stringify({ schema: MERGE_SCHEMA, date, part: i + 1, parts: parts.length, groups: p }, null, 1) + '\n');
    return path;
  });
  const count = parts.flat().reduce((a, c) => a + c.notes.length, 0);
  console.log(`garden: prepared merges ${date}: ${groups.length} group(s) of ${count} note(s) in ${parts.length} part(s)`);
  for (const p of paths) console.log(`part: ${p}`);
  return 0;
}

class MergeRefusal extends Error {}

function readProposals(path, date) {
  let data;
  try { data = JSON.parse(readFileSync(path, 'utf8')); } catch {
    throw new MergeRefusal(existsSync(path) ? `${path} is not JSON` : `${path} is missing`);
  }
  if (!data || typeof data !== 'object' || !Array.isArray(data.proposals)) throw new MergeRefusal(`${path} has no proposals list`);
  if (data.date !== date) throw new MergeRefusal(`${path} is for ${oneLine(data.date).slice(0, 20)}, not ${date}`);
  return data.proposals;
}

// The op as the applier takes it: the known fields only.
function cleanOp(p) {
  const kind = String(p.op).toUpperCase();
  const slug = (v) => String(v || '').trim();
  if (kind === 'MERGE') {
    const op = { op: 'MERGE', keep: slug(p.keep), retire: slug(p.retire) };
    if (typeof p.description === 'string') op.description = p.description;
    if (typeof p.body === 'string') op.body = p.body;
    return op;
  }
  return { op: 'SUPERSEDE', old: slug(p.old), new: slug(p.new) };
}

const quoted = (n) => `"${oneLine(n.meta.ruling || n.meta.description).replace(/"/g, "'").slice(0, 200)}"`;
const askLine = (a, b) => `- ${link(a.slug)}, ruled ${ruledOn(a.meta)}: ${quoted(a)}; or ${link(b.slug)}, ruled ${ruledOn(b.meta)}: ${quoted(b)}`;

// The flags file with the sections record-merges owns (`by`: { notes, ask }) replaced, each
// removed when it has no items. The code jobs wrote the rest of the file earlier tonight, and it
// is kept as it is.
const MODEL_SECTIONS = ['notes', 'ask'];
export function withModelSections(existing, date, by) {
  let kept = String(existing || '');
  for (const key of MODEL_SECTIONS) {
    const [, title] = SECTIONS.find(([k]) => k === key);
    kept = kept.replace(new RegExp(`(?:^|\\n)## ${title}\\n[\\s\\S]*?(?=\\n## |$)`), '');
  }
  kept = kept.replace(/\n+$/, '');
  const hasSections = !!kept && /^## /m.test(kept);
  const added = MODEL_SECTIONS.filter((k) => by[k] && by[k].length).map((key) => {
    const [, title, intro] = SECTIONS.find(([k]) => k === key);
    return [`## ${title}`, '', intro, '', ...by[key], ''].join('\n');
  });
  if (!added.length) return hasSections ? `${kept}\n` : '';
  return `${hasSections ? `${kept}\n\n` : flagsHeader(date)}${added.join('\n')}`;
}

const logEvent = (cfg, type, fields) => writeEvent(cfg.stateDir, type, fields, cfg.now());

function recordMerges(cfg, date, today, dryRun) {
  const files = mergeFiles(cfg, date);
  let index;
  try { index = JSON.parse(readFileSync(files.index, 'utf8')); } catch {
    console.log(`garden: NOT recorded: nothing prepared for ${date}; run prepare-merges first`);
    return 1;
  }
  const parts = Number.isInteger(index && index.parts) ? index.parts : -1;
  if (!index || index.date !== date || parts < 0) { console.log(`garden: NOT recorded: the prepared file for ${date} is malformed`); return 1; }

  // Which notes the model was shown together: slug -> "<part>/<chunk>".
  const shown = new Map();
  const proposals = [];
  try {
    for (let n = 1; n <= parts; n++) {
      const part = JSON.parse(readFileSync(files.part(n), 'utf8'));
      (part.groups || []).forEach((g, k) => { for (const note of g.notes || []) shown.set(note.slug, `${n}/${k}`); });
      proposals.push(...readProposals(files.proposals(n), date));
    }
  } catch (e) {
    console.log(`garden: NOT recorded: ${e instanceof MergeRefusal ? e.message : 'a prepared part is unreadable'}`);
    return 1;
  }

  const work = new Map(listNotes(cfg.store).map((n) => [n.slug, n]));
  const ctx = { today, todayDate: date, commitTime: (slug) => storeCommitTime(cfg.store, slug) };
  const ops = [];
  const asks = [];
  const flagged = [];
  const asked = new Set();
  const rejected = [];
  const reject = (p, reason) => {
    rejected.push(PAIR_OPS.includes(String(p && p.op).toUpperCase()) ? String(p.op).toUpperCase() : 'other');
    const [a, b] = p && typeof p === 'object' ? pairSlugs(p) : [];
    console.log(`REJECTED ${oneLine(p && p.op).toUpperCase().slice(0, 20) || '(no op)'} ${oneLine(b).slice(0, 80)} -> ${oneLine(a).slice(0, 80)} — ${reason}`);
  };
  for (const p of proposals) {
    if (!p || typeof p !== 'object' || Array.isArray(p) || !PAIR_OPS.includes(String(p.op).toUpperCase())) { reject(p, 'not a MERGE or SUPERSEDE proposal'); continue; }
    const [a, b] = pairSlugs(p).map((s) => String(s || '').trim());
    if (!shown.has(a) || shown.get(a) !== shown.get(b)) { reject(p, 'the two notes were not compared together'); continue; }
    const op = cleanOp(p);
    const r = pairOp(op, (s) => work.get(s) || null, ctx);
    if (r.refusal) { reject(p, r.refusal); continue; }
    if (r.ask || r.flag) {
      const key = [a, b].sort().join(' ');
      if (!asked.has(key)) { asked.add(key); (r.ask ? asks : flagged).push(askLine(work.get(b), work.get(a))); }
      continue;
    }
    // Later proposals see the notes as this one leaves them.
    for (const c of r.changes) work.set(c.slug, { ...work.get(c.slug), raw: c.raw, meta: { ...parseNote(c.raw).meta, slug: c.slug, name: c.slug } });
    ops.push(op);
  }

  let applyFailed = null;
  if (ops.length) {
    const r = spawnSync(process.execPath, [join(HERE, 'apply.mjs'), '--garden', '-', '--date', date, ...(dryRun ? ['--dry-run'] : [])], {
      encoding: 'utf8', input: JSON.stringify({ date, ops }),
    });
    const out = (r.stdout || '').trimEnd();
    if (out) console.log(out);
    if (r.error || r.status !== 0 || /^apply unavailable:/m.test(out)) applyFailed = r.error ? r.error.message : `exit ${r.status}`;
  }
  const summary = `garden: merges ${date}: ${ops.length} op(s), ${asks.length} to ask the owner, ${flagged.length} flagged, ${rejected.length} rejected`;
  if (dryRun) {
    for (const a of asks) console.log(`ASK     ${a.slice(2)}`);
    for (const a of flagged) console.log(`FLAG    ${a.slice(2)}`);
    console.log(`${summary} [dry-run, nothing written]`);
    return 0;
  }
  let existing = '';
  try { existing = readFileSync(cfg.flagsFile, 'utf8'); } catch { /* none yet */ }
  atomicWrite(cfg.flagsFile, withModelSections(existing, date, { notes: flagged, ask: asks }));
  for (const kind of rejected) logEvent(cfg, 'garden-reject', { op: kind });
  for (const f of files.scratch()) { try { unlinkSync(f); } catch { /* gone */ } }
  if (applyFailed) console.log(`garden: the applier failed (${applyFailed}); no note changed tonight`);
  console.log(summary);
  return 0;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const a = { cmd: null, date: null, dryRun: false };
  let i = 0;
  if (SUBCOMMANDS.includes(argv[0])) { a.cmd = argv[0]; i = 1; }
  for (; i < argv.length; i++) {
    const k = argv[i];
    if (k === '--dry-run') a.dryRun = true;
    else if (k === '--date') a.date = argv[++i] || '';
    else if (k.startsWith('--date=')) a.date = k.slice('--date='.length);
    else return { error: `unknown argument: ${oneLine(k).slice(0, 40)}` };
  }
  return a;
}

function main() {
  const refused = assertNoLiveOverrides('garden');
  if (refused) {
    console.log(refused);
    return 3;
  }
  const cfg = config();
  const args = parseArgs(process.argv.slice(2));
  if (args.error) { console.log(`garden: ${args.error}`); return 1; }
  const today = localDate(cfg.now());
  const date = args.date === null ? today : args.date;
  if (!isIsoDate(date)) { console.log('garden: --date must be YYYY-MM-DD'); return 1; }
  if (args.cmd === 'prepare-merges') return prepareMerges(cfg, date);
  if (args.cmd === 'record-merges') return recordMerges(cfg, date, today, args.dryRun);

  const notes = listNotes(cfg.store);
  const plan = planGarden(notes, { today, date, renameMap: renames(cfg.store), elsewhere: otherTargets(cfg), cfg });

  // Every change goes through the applier, as one batch of ops.
  let applyFailed = null;
  if (plan.ops.length) {
    const r = spawnSync(process.execPath, [join(HERE, 'apply.mjs'), '--garden', '-', '--date', date, ...(args.dryRun ? ['--dry-run'] : [])], {
      encoding: 'utf8', input: JSON.stringify({ date, ops: plan.ops }),
    });
    const out = (r.stdout || '').trimEnd();
    if (out) console.log(out);
    if (r.error || r.status !== 0 || /^apply unavailable:/m.test(out)) applyFailed = r.error ? r.error.message : `exit ${r.status}`;
  }

  const flags = renderFlags(date, plan.sections);
  const flagCount = Object.values(plan.sections).reduce((a, s) => a + s.length, 0);
  if (args.dryRun) {
    for (const row of plan.rows) console.log(`QUEUE   ${row.note}  (${row.reason} @ ${row.superseded_by_commit.slice(0, 7)})`);
    if (flags) console.log(`\n# --- would write state/memory-garden.md ---\n${flags}`);
    console.log(`garden: ${date}: ${plan.ops.length} op(s), ${flagCount} flag(s), ${plan.rows.length} retire-queue row(s) [dry-run, nothing written]`);
    return 0;
  }
  try { mkdirSync(cfg.stateDir, { recursive: true }); } catch { /* fail-open */ }
  atomicWrite(cfg.flagsFile, flags);
  if (plan.rows.length) appendFileSync(cfg.queueFile, plan.rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  if (applyFailed) console.log(`garden: the applier failed (${applyFailed}); no note changed tonight`);
  console.log(`garden: ${date}: ${plan.ops.length} op(s), ${flagCount} flag(s) -> state/memory-garden.md, ${plan.rows.length} retire-queue row(s)`);
  return 0;
}

if (IS_ENTRYPOINT) {
  try {
    const code = main();
    process.exit(typeof code === 'number' ? code : 0);
  } catch (err) {
    console.log(`garden unavailable: ${err && err.message ? err.message : String(err)}`);
    process.exit(0);
  }
}

export { config, listNotes };
