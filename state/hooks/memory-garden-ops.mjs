// memory-garden-ops.mjs — the applier's check of the gardener's ops (formats §3.1, §12.3).
//
// `apply.mjs --garden` takes the gardener's itemised ops and hands them here. Each op is checked
// against the notes as the ops before it leave them: EXPIRE, STRIP and FIX_LINK on one note
// (memory-notes.mjs `gardenOp`), MERGE and SUPERSEDE on two notes of one subject (memory-merge.mjs
// `pairOp`, with the influence cap and the newer-ruling rule), and the core budget over the result
// (an op may leave an over-full core as it is, never make it bigger). A refused op is skipped; the
// others still apply. This module decides and writes nothing: apply.mjs writes the changed notes,
// MEMORY.md and one commit, so it stays the only writer.
//
// Exports:
//   readGardenOps(arg)                -> the op list from `{date, ops}` or a bare list (a file path, or
//                                        `-` for stdin), [] when empty, null when malformed
//   planGardenOps(ops, notes, ctx)    -> { applied, refused, changed, projected }: `notes` are
//                                        [{ slug, raw, meta, path }] (memory-notes.mjs readStore);
//                                        ctx is { today, todayDate, commitTime(slug) }; `changed`
//                                        maps each changed slug to { raw, path }
//   describeOp(op), opSlug(op), GARDEN_EVENTS
//                                     -> the printed form of an op, the note its event names, and
//                                        each op's §13 event type
//   gardenCommitMessage(applied, todayDate)
//                                     -> the §3.5 subject, and a body naming each merge and supersede
//
// Node built-ins only. British English in prose and comments; American English in identifiers.

import { readFileSync } from 'node:fs';

import { parseNote, oneLine, SLUG_PATTERN, gardenOp } from './memory-notes.mjs';
import { coreMeasure } from './memory-core.mjs';
import { pairOp, pairSlugs, PAIR_OPS } from './memory-merge.mjs';

export function readGardenOps(arg) {
  let txt = '';
  try { txt = readFileSync(arg === '-' ? 0 : arg, 'utf8'); } catch { return null; }
  txt = txt.trim();
  if (!txt) return [];
  let parsed;
  try { parsed = JSON.parse(txt); } catch { return null; }
  const ops = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.ops) ? parsed.ops : null;
  return ops && ops.every((o) => o && typeof o === 'object' && !Array.isArray(o)) ? ops : null;
}

const kindOf = (op) => String(op && op.op || '').toUpperCase();

export function describeOp(op) {
  const kind = kindOf(op);
  if (PAIR_OPS.includes(kind)) {
    const [stays, goes] = pairSlugs(op).map((s) => oneLine(s).slice(0, 80) || '(no slug)');
    return `${kind} ${goes} -> ${stays}`;
  }
  const slug = oneLine(op.slug).slice(0, 80) || '(no slug)';
  return kind === 'FIX_LINK' ? `${kind} ${slug} ${oneLine(op.from).slice(0, 80)} -> ${oneLine(op.to).slice(0, 80)}` : `${kind} ${slug}`;
}

export const GARDEN_EVENTS = Object.freeze({ EXPIRE: 'expire', STRIP: 'strip', FIX_LINK: 'fix-link', MERGE: 'merge', SUPERSEDE: 'supersede' });

// The note an op's event names: the one it changes, or for a pair the one that goes.
export const opSlug = (op) => oneLine(PAIR_OPS.includes(kindOf(op)) ? pairSlugs(op)[1] : op.slug).slice(0, 80);

export function planGardenOps(ops, notes, { today, todayDate, commitTime }) {
  const work = new Map();
  for (const n of notes) work.set(n.slug, { raw: n.raw, meta: { ...n.meta, slug: n.slug }, path: n.path, changed: false });
  const exists = (slug) => work.has(slug);
  const projected = () => [...work.values()].map((x) => x.meta);
  const applied = [];
  const refused = [];
  const pairCtx = { today, todayDate, commitTime };
  const pairGet = (slug) => (work.has(slug) ? { slug, raw: work.get(slug).raw, meta: work.get(slug).meta } : null);
  for (const op of ops) {
    let changes;
    if (PAIR_OPS.includes(kindOf(op))) {
      const r = pairOp(op, pairGet, pairCtx);
      if (r.refusal || r.ask || r.flag) {
        refused.push({ op, reason: r.refusal || (r.ask ? `ask Owner: ${r.ask}` : `flagged for Nova: ${r.flag}`) });
        continue;
      }
      changes = r.changes;
    } else {
      const slug = String(op.slug || '').trim();
      const cur = SLUG_PATTERN.test(slug) ? work.get(slug) || null : null;
      const r = gardenOp(op, cur, { today, todayDate, exists });
      if (r.refusal) { refused.push({ op, reason: r.refusal }); continue; }
      changes = [{ slug, raw: r.raw }];
    }
    const next = new Map(changes.map((c) => {
      const cur = work.get(c.slug);
      return [c.slug, { ...cur.meta, ...parseNote(c.raw).meta, slug: c.slug, name: cur.meta.name }];
    }));
    // Core budget (§8): an op may leave an over-full core as it is, never make it bigger.
    const before = coreMeasure(projected());
    const after = coreMeasure(projected().map((n) => next.get(n.slug) || n));
    if (!after.fits && (after.lines > before.lines || after.tokens > before.tokens)) {
      refused.push({ op, reason: `core is full (${after.lines} lines, ${after.tokens} tokens), and this op makes it bigger` });
      continue;
    }
    for (const c of changes) work.set(c.slug, { ...work.get(c.slug), raw: c.raw, meta: next.get(c.slug), changed: true });
    applied.push(op);
  }
  const changed = new Map([...work].filter(([, x]) => x.changed).map(([slug, x]) => [slug, { raw: x.raw, path: x.path }]));
  return { applied, refused, changed, projected: projected() };
}

// A merge or supersede names both notes in the body, so the store's history shows where each
// retired note went.
export function gardenCommitMessage(applied, todayDate) {
  const why = applied.filter((op) => PAIR_OPS.includes(kindOf(op))).map((op) => {
    const [stays, goes] = pairSlugs(op);
    return kindOf(op) === 'MERGE' ? `- merged ${goes} into ${stays}` : `- ${goes} superseded by ${stays}`;
  });
  return `memory-garden: ${applied.length} change(s) ${todayDate}${why.length ? `\n\n${why.join('\n')}` : ''}`;
}
