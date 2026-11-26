// memory-rank.test.mjs — the shared note ranker (state/hooks/memory-rank.mjs, formats §10.2).
// The push, /recall, the read and Door pushes and the gardener all rank with it, so its public
// API is the seam tested here.
// Run: node --test state/hooks/memory-rank.test.mjs  (or: node state/hooks/test-all.mjs)
//
// The golden set (fixtures/memory/golden/, formats §12.7) is the calibration: every case
// puts its note in the top 3, and no trivial or off-topic message clears the threshold.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  tokenize, isTrivial, rankNotes, createIndex, search,
  SCORE_THRESHOLD, MIN_MATCHED_TERMS, FIELD_WEIGHTS,
} from './memory-rank.mjs';

const GOLDEN = join(import.meta.dirname, 'fixtures', 'memory', 'golden');
const NOTES = JSON.parse(readFileSync(join(GOLDEN, 'notes.json'), 'utf8')).notes;
const SET = JSON.parse(readFileSync(join(GOLDEN, 'cases.json'), 'utf8'));

const note = (slug, description, body = '', subject = 'test-subject') => ({ slug, description, body, subject });

// ---------------------------------------------------------------------------
// Tokeniser: whole words, stopwords, folding.
// ---------------------------------------------------------------------------

test('tokenises into whole lower-case words with stopwords dropped', () => {
  assert.deepEqual(tokenize('Can you check the allotment board for me?'), ['check', 'allotment', 'board']);
});

test('folds diacritics, so Café and Cafe are the same word', () => {
  assert.deepEqual(tokenize('Café'), tokenize('Cafe'));
  assert.deepEqual(tokenize('CAFÉ trip'), ['cafe', 'trip']);
});

test('folds simple plurals and verb endings to one stem on both sides', () => {
  assert.deepEqual(tokenize('tickets'), tokenize('ticket'));
  assert.deepEqual(tokenize('booking'), tokenize('booked'));
  assert.deepEqual(tokenize('links'), tokenize('link'));
});

test('a word that names an object built-in is still a plain word, with or without extra aliases', () => {
  const words = 'constructor toString valueOf hasOwnProperty __proto__ isPrototypeOf';
  const expected = ['constructor', 'tostr', 'valueof', 'hasownproperty', 'proto', 'isprototypeof'];
  assert.deepEqual(tokenize(words), expected);
  assert.deepEqual(tokenize(words, { aliases: { bob: 'robert' } }), expected);
  assert.deepEqual(tokenize('Bob and the constructor', { aliases: { bob: 'robert' } }), ['robert', 'constructor']);
  const notes = [note('site-constructor-visit', 'The constructor walks the tower site on Tuesdays.')];
  assert.equal(rankNotes(notes, 'constructor tower', { threshold: 0, minTerms: 2 })[0].slug, 'site-constructor-visit');
});

test('matches whole words only, never a substring', () => {
  const notes = [note('art-gallery-visit', 'The art gallery visit is on Friday.', 'Art gallery.')];
  assert.deepEqual(rankNotes(notes, 'start the restart party', { threshold: 0, minTerms: 1 }), []);
  assert.equal(rankNotes(notes, 'art gallery', { threshold: 0, minTerms: 1 })[0].slug, 'art-gallery-visit');
});

// ---------------------------------------------------------------------------
// Trivial messages.
// ---------------------------------------------------------------------------

test('acknowledgements and one-word messages are trivial', () => {
  for (const m of ['ok', 'OK.', 'thanks!', 'yes', 'Thank you', 'go ahead', 'send it', '👍', '', '   ', 'allotment']) {
    assert.equal(isTrivial(m), true, m);
  }
  assert.equal(isTrivial('raise a github issue'), false);
});

// ---------------------------------------------------------------------------
// Weighting and order.
// ---------------------------------------------------------------------------

test('a match in the name or description outranks the same match only in the body', () => {
  const notes = [
    note('body-only', 'Something unrelated entirely.', 'Mentions payroll cutoff in passing.'),
    note('payroll-cutoff', 'Payroll cutoff is the 25th.', 'Details.'),
  ];
  const got = rankNotes(notes, 'payroll cutoff', { threshold: 0, minTerms: 1 }).map((r) => r.slug);
  assert.deepEqual(got, ['payroll-cutoff', 'body-only']);
  assert.ok(FIELD_WEIGHTS.name > FIELD_WEIGHTS.body && FIELD_WEIGHTS.description > FIELD_WEIGHTS.body);
});

test('a rare word weighs more than a common one', () => {
  const notes = [
    note('common-a', 'Report the weekly report.', ''),
    note('common-b', 'Report on Friday.', ''),
    note('rare', 'Escrow release goes to the report.', ''),
  ];
  const got = rankNotes(notes, 'escrow report', { threshold: 0, minTerms: 1 });
  assert.equal(got[0].slug, 'rare');
});

test('ties break by slug, so the order is deterministic', () => {
  const notes = [note('zeta-note', 'Payroll cutoff.'), note('alpha-note', 'Payroll cutoff.')];
  const got = rankNotes(notes, 'payroll cutoff', { threshold: 0, minTerms: 1 }).map((r) => r.slug);
  assert.deepEqual(got, ['alpha-note', 'zeta-note']);
});

test('a result reports its score and the query words it matched', () => {
  const [r] = rankNotes([note('payroll-cutoff', 'Payroll cutoff is the 25th.')], 'when is the payroll cutoff', { threshold: 0, minTerms: 1 });
  assert.equal(r.slug, 'payroll-cutoff');
  assert.ok(r.score > 0);
  assert.deepEqual([...r.matched].sort(), ['cutoff', 'payroll']);
});

test('the generic index ranks any documents by named fields', () => {
  const index = createIndex([
    { id: 'a', fields: { description: 'payroll cutoff' } },
    { id: 'b', fields: { body: 'payroll cutoff' } },
  ]);
  assert.deepEqual(search(index, 'payroll cutoff', { threshold: 0, minTerms: 1 }).map((r) => r.id), ['a', 'b']);
  assert.deepEqual(search(index, '', { threshold: 0, minTerms: 1 }), []);
});

test('an alias maps a query word onto the stored word', () => {
  const notes = [note('favourite-cafe', 'The favourite café is on the harbour front.')];
  assert.equal(rankNotes(notes, 'favorite cafe', { threshold: 0, minTerms: 2 })[0].slug, 'favourite-cafe');
  const custom = [note('pria-allotment', 'Pria runs the allotment.')];
  assert.equal(rankNotes(custom, 'prya allotment', { threshold: 0, minTerms: 2 }).length, 0);
  assert.equal(rankNotes(custom, 'prya allotment', { threshold: 0, minTerms: 2, aliases: { prya: 'pria' } })[0].slug, 'pria-allotment');
});

// ---------------------------------------------------------------------------
// The threshold.
// ---------------------------------------------------------------------------

test('one shared word is never enough to qualify', () => {
  assert.ok(MIN_MATCHED_TERMS >= 2);
  const notes = [note('payroll-cutoff', 'Payroll cutoff is the 25th.')];
  assert.deepEqual(rankNotes(notes, 'payroll rocks today'), []);
});

// ---------------------------------------------------------------------------
// The golden set (formats §12.7).
// ---------------------------------------------------------------------------

test('the golden set has a case for each labelled miss', () => {
  const incidents = new Set(SET.cases.map((c) => c.incident));
  for (const i of ['boiler', 'trip-doc', 'doc-anchors', 'priya-pria', 'choir-night', 'writing-warmth', 'issue-habits', 'backup-report']) {
    assert.ok(incidents.has(i), i);
  }
  for (const c of SET.cases) assert.ok(NOTES.some((n) => n.slug === c.expect), `${c.id}: note ${c.expect} is in notes.json`);
});

for (const c of SET.cases) {
  test(`golden ${c.id}: ${c.expect} is in the top 3 and above the threshold`, () => {
    const got = rankNotes(NOTES, c.message).slice(0, 3);
    assert.ok(got.some((r) => r.slug === c.expect), `top 3 were ${JSON.stringify(got.map((r) => [r.slug, +r.score.toFixed(2)]))}`);
    assert.ok(got.find((r) => r.slug === c.expect).score >= SCORE_THRESHOLD);
  });
}

for (const m of SET.trivial) {
  test(`trivial "${m}" is trivial and ranks nothing`, () => {
    assert.equal(isTrivial(m), true);
  });
}

for (const m of SET.belowThreshold) {
  test(`off-topic "${m}" clears no note`, () => {
    assert.equal(isTrivial(m), false, 'an off-topic case is not trivial, so it tests the threshold');
    assert.deepEqual(rankNotes(NOTES, m).map((r) => r.slug), []);
  });
}
