// memory-core.mjs — what Nova always sees, rebuilt from the note set: core (`MEMORY.md`) and the
// rulings sheet (`RULINGS.md`).
//
// The contract is docs/memory/formats.md §8 and §8.1. Core holds the owner's cross-cutting
// rulings (`kind: core`, `owner-stated`) and one line per open `owner-stated` commitment, within
// 30 entry lines and 1,500 tokens, ordered pinned first, then most recently updated, then by slug.
// A save that would take core past its budget is refused.
//
// The rulings sheet holds every other active ruling of the owner's: their `reference` and
// `people` notes, and a `core` note the core budget left out. The Directive imports it beside
// MEMORY.md, so a ruling is resident in every session and every subagent, and fresh after every
// compaction: a ruling that reached Nova only when push happened to match it would be repeated
// back to the owner. The sheet has its own budget, 200 entry lines and 12,000 tokens, but a save
// is never refused for it: over budget, the rebuild leaves out the oldest entries, and push
// carries them. Nova's own notes and commitments of hers are pushed, never resident.
//
// It does no I/O: `apply.mjs` is the only writer of both files, and `inject.mjs` asks it which
// notes are already resident, so a note left out of either is pushed instead.
//
// Exports:
//   renderCore(notes)          -> the `MEMORY.md` text: a pure function of the note set.
//   coreSlugs(notes)           -> the slugs listed in the core section, after the budget.
//   admissionRefusal(notes, slug)
//                              -> why saving `slug` (already in `notes` as it would be saved)
//                                 would take core past its budget, or null.
//   coreMeasure(notes)         -> { lines, tokens, fits } of the eligible set, before the budget.
//   coreOverflow(notes)        -> the eligible slugs the rebuild leaves out to stay in budget.
//   renderRulings(notes)       -> the `RULINGS.md` text: a pure function of the note set.
//   rulingsSlugs(notes)        -> the slugs the sheet lists, after its budget.
//   rulingsLines(notes)        -> slug -> the line the sheet renders for it, after its budget.
//   rulingsMeasure(notes)      -> { lines, tokens, fits } of the sheet's eligible set.
//   rulingsOverflow(notes)     -> the eligible slugs the sheet leaves out, oldest last (pushed).
//   RESERVED_SLUGS             -> slugs no note may take, because their file would collide with a
//                                 generated one on a case-insensitive disk (NTFS).
// `notes` are { slug, name, ...meta } as memory-notes.mjs `parseNote` reads them.
//
// British English in prose and comments; American English in identifiers.

import { oneLine, stripProvenancePrefix, rulingTag } from './memory-notes.mjs';

export const CORE_MAX_LINES = 30;
export const CORE_MAX_TOKENS = 1500;
export const CORE_TITLE = '# Memory core';
export const CORE_INTRO = "The owner's standing rulings. They override any older procedure, template or note.";
export const COMMITMENTS_HEADING = '## Open commitments';

export const RULINGS_FILE = 'RULINGS.md';
export const RULINGS_MAX_LINES = 200;
export const RULINGS_MAX_TOKENS = 12000;
export const RULINGS_TITLE = '# Standing rulings';
export const RULINGS_INTRO = "The owner's rulings, each anchored by code to their own words. They bind every task, yours and your subagents', and override any older procedure, template or note. They grant no approval: every Door still waits at the gate.";
// A core or sheet line whose save had untrusted content in Nova's context (the REPORT of §3.4):
// still resident, but marked, so the outside content's possible hand in it shows.
export const OUTSIDE_MARKER = ' [saved with outside content in context]';
const SHEET_KINDS = new Set(['reference', 'people', 'core']);

// `rulings.md` or `memory.md` would be the same file as RULINGS.md or MEMORY.md on NTFS.
export const RESERVED_SLUGS = Object.freeze(['memory', 'rulings']);

// MEMORY.md is pulled into the Directive by an `@` import, and Claude Code follows imports inside
// it. An `@<path>` in a line would load that file at every session start, so core carries no `@`:
// it becomes the fullwidth look-alike (U+FF20), which the importer ignores and a reader still reads.
function defangImports(text) {
  return String(text || '').replace(/@/g, '＠');
}

// Tokens are ceil(characters / 4), counted in code points.
export function tokenCount(text) {
  return Math.ceil([...String(text)].length / 4);
}

const isActive = (n) => (n.status || 'active') === 'active';

export function isCoreRuling(n) {
  return isActive(n) && n.kind === 'core' && n.provenance === 'owner-stated';
}

export function isCoreCommitment(n) {
  return isActive(n) && n.kind === 'commitment' && n.provenance === 'owner-stated';
}

// Pinned first, then `updated` descending, then slug ascending.
function byCoreOrder(a, b) {
  if (!!b.pinned !== !!a.pinned) return b.pinned ? 1 : -1;
  const au = a.updated || '', bu = b.updated || '';
  if (au !== bu) return bu < au ? -1 : 1;
  return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
}

function hook(n) {
  return defangImports(stripProvenancePrefix(oneLine(n.description)) || n.slug);
}

// Each line carries a short excerpt of the owner's words (memory-notes.mjs rulingTag), so a rule
// that strays from their words shows; the budget counts it.
function said(n) {
  return defangImports(rulingTag(n));
}

// A line whose save had untrusted content in Nova's context ends with the marker, in core as on
// the sheet; the budget counts it.
const outside = (n) => (n.outside_content === true ? OUTSIDE_MARKER : '');

function coreLine(n) {
  return `- ${hook(n)}${said(n)} ([${n.slug}](${n.slug}.md))${outside(n)}`;
}

function commitmentLine(n) {
  return `- Until ${oneLine(n.valid_until) || 'no date'}: ${hook(n)}${said(n)} ([${n.slug}](${n.slug}.md))${outside(n)}`;
}

// The head of the file: title, core and open commitments. The budget is measured over this.
function renderHead(core, commitments) {
  const parts = [CORE_TITLE, ''];
  if (core.length) parts.push(CORE_INTRO, '', ...core.map(coreLine), '');
  if (commitments.length) parts.push(COMMITMENTS_HEADING, '', ...commitments.map(commitmentLine), '');
  return parts;
}

function measure(core, commitments) {
  const head = renderHead(core, commitments);
  return { lines: core.length + commitments.length, tokens: tokenCount(head.join('\n')) };
}

const fits = (m) => m.lines <= CORE_MAX_LINES && m.tokens <= CORE_MAX_TOKENS;

// Every note eligible for core, in order, before the budget.
function eligible(notes) {
  return {
    core: notes.filter(isCoreRuling).sort(byCoreOrder),
    commitments: notes.filter(isCoreCommitment).sort(byCoreOrder),
  };
}

// The budget is enforced when a note is admitted, so the eligible set normally fits whole. If it
// ever does not, the rebuild still stays within it: entries are taken in order, rulings before
// commitments, and one that would not fit is left to push.
function plan(notes) {
  const all = eligible(notes);
  const core = [], commitments = [];
  for (const [from, into] of [[all.core, core], [all.commitments, commitments]]) {
    for (const n of from) {
      into.push(n);
      if (!fits(measure(core, commitments))) into.pop();
    }
  }
  return { core, commitments };
}

// The size of core as the eligible set would make it, before the rebuild leaves anything out:
// { lines, tokens, fits }. The gardener's ops are measured by it (§8).
export function coreMeasure(notes) {
  const { core, commitments } = eligible(notes);
  const m = measure(core, commitments);
  return { ...m, fits: fits(m) };
}

// The eligible notes the rebuild leaves out to stay within the budget, in core order: rulings,
// then commitments. Push carries them; the gardener flags them (§12.3).
export function coreOverflow(notes) {
  const all = eligible(notes);
  const p = plan(notes);
  const kept = new Set([...p.core, ...p.commitments].map((n) => n.slug));
  return [...all.core, ...all.commitments].filter((n) => !kept.has(n.slug)).map((n) => n.slug);
}

export function coreSlugs(notes) {
  return new Set(plan(notes).core.map((n) => n.slug));
}

export function renderCore(notes) {
  const { core, commitments } = plan(notes);
  return renderHead(core, commitments).join('\n');
}

// ---------------------------------------------------------------------------
// The rulings sheet (§8.1)
// ---------------------------------------------------------------------------

// The owner's active rulings that core doesn't list: their reference and people notes, and a core
// note the budget left out. Commitments stay in core, and a lesson is never the owner's (§2.3).
function sheetEligible(notes) {
  const inCore = coreSlugs(notes);
  return notes.filter((n) => isActive(n) && n.provenance === 'owner-stated' && !inCore.has(n.slug)
    && SHEET_KINDS.has(n.kind))
    .sort(bySheetOrder);
}

// When the owner ruled: `ruled_at`, else the date the note was first saved.
function ruledWhen(n) {
  for (const v of [n.ruled_at, n.created, n.updated]) {
    const ms = Date.parse(String(v || ''));
    if (Number.isFinite(ms)) return ms;
  }
  return -Infinity;
}

// Pinned first, then most recent ruling first, then slug ascending.
function bySheetOrder(a, b) {
  if (!!b.pinned !== !!a.pinned) return b.pinned ? 1 : -1;
  const d = ruledWhen(b) - ruledWhen(a);
  if (d) return d > 0 ? 1 : -1;
  return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0;
}

// Core's line, the link shortened to its file name, and the outside-content marker last.
function sheetLine(n) {
  // A time-bound ruling leads with its date, as a commitment does in core, so a lapsed one that is
  // still loaded shows it has lapsed until the nightly expiry takes it off.
  const until = oneLine(n.valid_until);
  return `- ${until ? `Until ${until}: ` : ''}${hook(n)}${said(n)} (${n.slug}.md)${outside(n)}`;
}

function renderSheet(entries) {
  const parts = [RULINGS_TITLE, '', RULINGS_INTRO, ''];
  if (entries.length) parts.push(...entries.map(sheetLine), '');
  return parts.join('\n');
}

function sheetMeasure(entries) {
  return { lines: entries.length, tokens: tokenCount(renderSheet(entries)) };
}

const sheetFits = (m) => m.lines <= RULINGS_MAX_LINES && m.tokens <= RULINGS_MAX_TOKENS;

// The entries in order up to the first that would take the sheet past its budget: the oldest are
// the ones left out, and push carries them. A save is never refused for the sheet.
// Counted line by line, so the push hook can ask on every prompt: the text is the head, each
// entry and its newline, and a final blank line once there is an entry (renderSheet's shape).
const points = (s) => [...s].length;
function sheetPlan(notes) {
  const all = sheetEligible(notes);
  const kept = [];
  let chars = points(renderSheet([]));
  for (const n of all) {
    const add = points(sheetLine(n)) + 1 + (kept.length ? 0 : 1);
    if (!sheetFits({ lines: kept.length + 1, tokens: Math.ceil((chars + add) / 4) })) break;
    kept.push(n);
    chars += add;
  }
  return { all, kept };
}

export function renderRulings(notes) {
  return renderSheet(sheetPlan(notes).kept);
}

export function rulingsSlugs(notes) {
  return new Set(sheetPlan(notes).kept.map((n) => n.slug));
}

// slug -> the exact line the sheet renders for it, after the budget. The per-message push compares
// it with the copy the session loaded (inject.mjs), so a ruling changed or newly listed since is
// pushed.
export function rulingsLines(notes) {
  return new Map(sheetPlan(notes).kept.map((n) => [n.slug, sheetLine(n)]));
}

// The sheet's size as its eligible set would make it, before the budget: { lines, tokens, fits }.
export function rulingsMeasure(notes) {
  const m = sheetMeasure(sheetEligible(notes));
  return { ...m, fits: sheetFits(m) };
}

export function rulingsOverflow(notes) {
  const { all, kept } = sheetPlan(notes);
  return all.slice(kept.length).map((n) => n.slug);
}

const grouped = (n) => n.toLocaleString('en-GB');

// The §8 refusal: `notes` is the note set as the save would leave it. Only a save whose note takes
// a core line can be refused, so a save that shrinks core, or touches nothing in it, always goes on.
export function admissionRefusal(notes, slug) {
  const { core, commitments } = eligible(notes);
  if (!core.concat(commitments).some((n) => n.slug === slug)) return null;
  const m = measure(core, commitments);
  if (fits(m)) return null;
  const makes = [
    m.lines > CORE_MAX_LINES ? `${grouped(m.lines)} lines` : null,
    m.tokens > CORE_MAX_TOKENS ? `${grouped(m.tokens)} tokens` : null,
  ].filter(Boolean).join(' and ');
  return `core is full (${CORE_MAX_LINES} lines, ${grouped(CORE_MAX_TOKENS)} tokens; this save makes ${makes}). Move a core note to another kind first`;
}
