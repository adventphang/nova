// memory-merge.mjs — the gardener's model proposals, checked (formats §12.3).
//
// Code groups, a model proposes, code validates. This module holds the two code halves:
//   candidateGroups(notes)   the notes a model may compare: active notes that share a `subject`.
//                            Notes with different subjects are never in one group.
//   pairOp(op, get, ctx)     one MERGE or SUPERSEDE, checked against the two notes as they stand:
//                            { changes: [{ slug, raw }] }; { ask } or { flag } when it is two of
//                            the owner's rulings code cannot order (nothing changes; Nova asks them,
//                            or is told); or { refusal }.
// `garden.mjs record-merges` runs pairOp over the model's proposals, and `apply.mjs --garden` runs
// it again over each op before it writes, so a hand-written op meets the same checks.
//
// The rules (§12.3):
//   - Both notes exist, are active, and share a subject.
//   - The influence cap. A proposal never retires a pinned note (that would unpin it), and the note
//     that stays never carries less authority than the one that goes: a ruling of the owner's
//     (`owner-stated`) is never superseded by, or merged into, a `self` or fenced note,
//     and Nova's own note is never replaced by a fenced one.
//   - A newer ruling wins, silently, at any age. The model decides only whether two notes
//     conflict; code decides which is newer. Code orders two notes by when the owner ruled
//     (`ruled_at`, set by code from the anchor, never by a later save), not by when Nova saved,
//     so an old ruling saved again never passes for a new one. A note with no `ruled_at` (saved
//     before it existed, or holding no ruling) is ordered by the day it was saved (`updated`), and
//     two such notes on the same day by the time of each one's last `remember:` commit in the
//     store; less than ORDER_WINDOW_HOURS apart, or with no commit to time them, the order is
//     unclear, as it is for two rulings given on the same day when either is known only by its
//     day. Of two of the owner's rulings, the one that stays must be the newer. When code can't order
//     them, nothing changes: the pair goes to "Ask the owner" when both were given under ASK_DAYS
//     ago, and is flagged for Nova under "Contradicts a note" otherwise.
//   - A merge loses nothing. The merged body keeps every line of the kept note's body, and the
//     merged text keeps the newer ruling's words (the kept ruling's description). When the kept
//     note is standing (pinned, or the owner's ruling), its description must be one of the two
//     existing ones and its body may only gain lines from the two notes: no new words enter a
//     ruling. Model text in any note passes the authority check and the scrub clean.
//
// The model never writes a note: these checks decide, and apply.mjs writes.
//
// Node built-ins only. British English in prose and comments; American English in identifiers.

import {
  parseNote, isSlug, isIsoDate, isRuledAt, oneLine, markStatus, setDescription, setBody, isStanding,
  sanitiseBody, PROVENANCE_PREFIX, MAX_DESCRIPTION_CHARS, MAX_BODY_CHARS,
} from './memory-notes.mjs';
import { localDate } from './memory-env.mjs';
import { git } from './memory-git.mjs';
import { authorityHits } from './memory-authority.mjs';
import { scrubFields } from './scrub.mjs';

export const PAIR_OPS = Object.freeze(['MERGE', 'SUPERSEDE']);
// Two of the owner's rulings code cannot order go to the owner when both are younger than this.
export const ASK_DAYS = 14;
// Two saves on the same day closer together than this are in an unclear order.
export const ORDER_WINDOW_HOURS = 12;

// ---------------------------------------------------------------------------
// Groups
// ---------------------------------------------------------------------------

// A note the model may compare: active, with a slug-shaped subject.
export function isCandidate(meta) {
  return !!meta && meta.status === 'active' && isSlug(meta.subject);
}

// [{ subject, notes }] for every subject with two or more candidates, subjects in order, each
// group's notes oldest first. `notes` is [{ slug, meta, ... }].
export function candidateGroups(notes) {
  const by = new Map();
  for (const n of notes) {
    if (!isCandidate(n.meta)) continue;
    const key = n.meta.subject;
    if (!by.has(key)) by.set(key, []);
    by.get(key).push(n);
  }
  const order = (a, b) => (String(a.meta.updated) < String(b.meta.updated) ? -1 : String(a.meta.updated) > String(b.meta.updated) ? 1 : a.slug < b.slug ? -1 : 1);
  return [...by.entries()]
    .filter(([, ns]) => ns.length >= 2)
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([subject, ns]) => ({ subject, notes: ns.slice().sort(order) }));
}

// ---------------------------------------------------------------------------
// Order and age
// ---------------------------------------------------------------------------

// When the store last saved a note through /remember (its last `remember: <slug> ` commit, so a
// gardener commit that changes no rule never moves it): an ISO instant, or null (no repo, or no
// such commit).
export function storeCommitTime(store, slug) {
  if (!isSlug(slug)) return null;
  const r = git(store, ['log', '-1', '--format=%cI', `--grep=^remember: ${slug} `, '--', `${slug}.md`]);
  const iso = r.ok ? r.stdout.trim() : '';
  return iso && Number.isFinite(Date.parse(iso)) ? iso : null;
}

// When a note's ruling was given: its `ruled_at` (set by code from the anchor: the turn's or
// episode's instant), else, for a note holding no ruling, the day it was saved (`updated`).
const isInstant = (s) => typeof s === 'string' && s.includes('T');
function ruledWhen(meta) {
  return isRuledAt(meta.ruled_at) ? meta.ruled_at : isIsoDate(meta.updated) ? meta.updated : null;
}
// The local day of a `ruled_at` instant, or the date itself.
function ruledDay(when) {
  return isInstant(when) ? localDate(new Date(when)) : when;
}

// 1 when note `a`'s ruling was given after `b`'s, -1 when before, 0 when code can't tell. Two
// instants order exactly. Otherwise the days decide; on the same day, two notes that both hold
// only a save day are ordered by their save commits, at least ORDER_WINDOW_HOURS apart, and any
// other pair is unclear.
export function compareRulings(a, b, commitTime) {
  const wa = ruledWhen(a.meta), wb = ruledWhen(b.meta);
  if (!wa || !wb) return 0;
  if (isInstant(wa) && isInstant(wb)) {
    const d = Date.parse(wa) - Date.parse(wb);
    return d === 0 ? 0 : d > 0 ? 1 : -1;
  }
  const da = ruledDay(wa), db = ruledDay(wb);
  if (da !== db) return da > db ? 1 : -1;
  if (isRuledAt(a.meta.ruled_at) || isRuledAt(b.meta.ruled_at)) return 0;
  const ta = commitTime(a.slug), tb = commitTime(b.slug);
  if (!ta || !tb) return 0;
  const d = Date.parse(ta) - Date.parse(tb);
  if (Math.abs(d) < ORDER_WINDOW_HOURS * 3600000) return 0;
  return d > 0 ? 1 : -1;
}

function daysBetween(from, to) {
  const [y1, m1, d1] = from.split('-').map(Number);
  const [y2, m2, d2] = to.split('-').map(Number);
  return Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86400000);
}

// The day a note's ruling was given (ruledWhen, as a local date), or null.
export function ruledOn(meta) {
  const when = ruledWhen(meta);
  return when ? ruledDay(when) : null;
}

// A ruling given on `ruledOn` is fresh while it is under ASK_DAYS old on `today`.
export function isFresh(meta, today) {
  const day = ruledOn(meta);
  return isIsoDate(day) && daysBetween(day, today) < ASK_DAYS;
}

// ---------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------

const isRuling = (meta) => meta.provenance === 'owner-stated';
// Authority, highest first: the owner's ruling, then Nova's own note, then a fenced one.
const RANK = { 'owner-stated': 3, self: 2, 'external-untrusted': 1 };
const rank = (meta) => RANK[meta.provenance] || 0;

const normalised = (s) => oneLine(s).toLowerCase();
const bodyLines = (text) => String(text || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

// The two notes an op names, in its own roles: { stays, goes } or { refusal }.
function pair(op, get) {
  const kind = String(op && op.op || '').toUpperCase();
  const [staysKey, goesKey] = kind === 'MERGE' ? ['keep', 'retire'] : ['new', 'old'];
  const staysSlug = String(op[staysKey] || '').trim();
  const goesSlug = String(op[goesKey] || '').trim();
  if (!isSlug(staysSlug) || !isSlug(goesSlug) || staysSlug === goesSlug) {
    return { refusal: `${staysKey} and ${goesKey} must be two different slugs` };
  }
  const stays = get(staysSlug), goes = get(goesSlug);
  if (!stays) return { refusal: `no note named ${staysSlug}` };
  if (!goes) return { refusal: `no note named ${goesSlug}` };
  for (const n of [stays, goes]) {
    if (n.meta.status !== 'active') return { refusal: `${n.slug} is already ${n.meta.status}` };
    if (!isCandidate(n.meta)) return { refusal: `${n.slug} has no subject the gardener compares by` };
  }
  if (stays.meta.subject !== goes.meta.subject) {
    return { refusal: `${staysSlug} and ${goesSlug} have different subjects, so they are never compared` };
  }
  return { stays, goes };
}

// The influence cap (§3.3), for a proposal: what goes is never pinned, and what stays carries at
// least its authority.
function capRefusal(stays, goes) {
  if (goes.meta.pinned === true) return `${goes.slug} is pinned; only a newer ruling from the owner, through /remember, changes it`;
  if (rank(stays.meta) < rank(goes.meta)) {
    return isRuling(goes.meta)
      ? `${goes.slug} is the owner's ruling, and ${stays.slug} is not, so it cannot replace it`
      : `${stays.slug} is a fenced reference, so it cannot replace ${goes.slug}`;
  }
  return null;
}

function supersede(op, stays, goes, ctx) {
  const ruled = isRuling(stays.meta) && isRuling(goes.meta);
  // A ruling over a note that holds none is the newer ruling on any date.
  if (ruled || !isRuling(stays.meta)) {
    const cmp = compareRulings(stays, goes, ctx.commitTime);
    if (cmp < 0) return { refusal: `${stays.slug} is older than ${goes.slug}, so it cannot supersede it` };
    if (ruled && cmp === 0) {
      return isFresh(stays.meta, ctx.today) && isFresh(goes.meta, ctx.today)
        ? { ask: `code cannot tell which ruling came last, and both are under ${ASK_DAYS} days old` }
        : { flag: 'code cannot tell which ruling came last' };
    }
    if (cmp === 0) return { refusal: `code cannot tell whether ${stays.slug} is newer than ${goes.slug}` };
  }
  return { changes: [{ slug: goes.slug, raw: markStatus(goes.raw, 'superseded', ctx.todayDate, { superseded_by: stays.slug }) }] };
}

function textRefusal(fields) {
  const present = Object.entries(fields).filter(([, v]) => v);
  if (!present.length) return null;
  const authority = authorityHits(Object.fromEntries(present));
  if (authority.length) return `the merged text is authority-shaped (${[...new Set(authority.map((h) => h.class))].join(', ')})`;
  const s = scrubFields(present.map(([field, text]) => ({ field, text })));
  if (s.refuse || s.hits.length) return `the merged text does not scrub clean (${[...new Set(s.hits.map((h) => h.class))].join(', ')})`;
  return null;
}

function merge(op, keep, retire, ctx) {
  if (isRuling(keep.meta) && isRuling(retire.meta) && compareRulings(keep, retire, ctx.commitTime) < 0) {
    return { refusal: `${retire.slug} holds the newer ruling, so keep ${retire.slug} instead` };
  }
  const standing = isStanding(keep.meta);
  const oldBody = parseNote(keep.raw).body;
  const description = op.description === undefined || op.description === null ? null : oneLine(op.description);
  const body = op.body === undefined || op.body === null ? null : sanitiseBody(String(op.body));
  if (description !== null) {
    if (!description || description.length > MAX_DESCRIPTION_CHARS) return { refusal: `the description must be one line of 1 to ${MAX_DESCRIPTION_CHARS} characters` };
    if (PROVENANCE_PREFIX.test(description)) return { refusal: 'the description carries provenance boilerplate' };
    if (standing && ![oneLine(keep.meta.description), oneLine(retire.meta.description)].includes(description)) {
      return { refusal: `${keep.slug} is standing, so its description must be one of the two existing ones` };
    }
  }
  if (body !== null) {
    if (!body || body.length > MAX_BODY_CHARS) return { refusal: `the body must be 1 to ${MAX_BODY_CHARS} characters` };
    const lines = new Set(bodyLines(body).map(normalised));
    const lost = bodyLines(oldBody).filter((l) => !lines.has(normalised(l)));
    if (lost.length) return { refusal: `the merged body drops ${lost.length} line(s) of ${keep.slug}` };
    if (standing) {
      const allowed = new Set([...bodyLines(oldBody), ...bodyLines(parseNote(retire.raw).body), oneLine(keep.meta.description), oneLine(retire.meta.description)].map(normalised));
      if (bodyLines(body).some((l) => !allowed.has(normalised(l)))) {
        return { refusal: `${keep.slug} is standing, so its body may only gain lines from the two notes` };
      }
    }
  }
  // The newer ruling's words stay: the kept ruling's rule text is its description or a body line.
  if (isRuling(keep.meta)) {
    const words = normalised(keep.meta.description);
    const kept = normalised(description ?? keep.meta.description) === words
      || bodyLines(body ?? oldBody).some((l) => normalised(l) === words);
    if (!kept) return { refusal: `the merged text drops the words of ${keep.slug}'s ruling` };
  }
  const t = textRefusal({ description: description !== null && description !== oneLine(keep.meta.description) ? description : null, body });
  if (t) return { refusal: t };
  let raw = keep.raw;
  if (description !== null && description !== oneLine(keep.meta.description)) {
    raw = setDescription(raw, description);
    if (raw === null) return { refusal: `${keep.slug} has no description line` };
  }
  if (body !== null) raw = setBody(raw, body);
  const changes = [{ slug: retire.slug, raw: markStatus(retire.raw, 'superseded', ctx.todayDate, { superseded_by: keep.slug }) }];
  if (raw !== keep.raw) changes.unshift({ slug: keep.slug, raw });
  return { changes };
}

// One MERGE or SUPERSEDE. `get(slug)` returns { slug, raw, meta } or null; ctx is { today (the
// clock's day), todayDate (written to `updated`), commitTime(slug) }.
export function pairOp(op, get, ctx) {
  const kind = String(op && op.op || '').toUpperCase();
  if (!PAIR_OPS.includes(kind)) return { refusal: `unknown op '${oneLine(kind).slice(0, 20)}'` };
  const p = pair(op, get);
  if (p.refusal) return p;
  const cap = capRefusal(p.stays, p.goes);
  if (cap) return { refusal: `influence cap — ${cap}` };
  return kind === 'MERGE' ? merge(op, p.stays, p.goes, ctx) : supersede(op, p.stays, p.goes, ctx);
}

// The two slugs an op names, the one that stays first.
export function pairSlugs(op) {
  const kind = String(op && op.op || '').toUpperCase();
  return kind === 'MERGE' ? [op.keep, op.retire] : [op.new, op.old];
}
