// scrub.test.mjs — the shared scrub's public contract (scrub.mjs).
// Run: node --test state/hooks/scrub.test.mjs
//
// scrub.mjs is a library shared by apply, capture, recall and the Night-loop scan, so its
// exports are the seam here. The /remember process seam is scrub.precision.test.mjs.
// Every credential below is fake and built at run time, so no file holds one.
// node:test + node:assert only — no external deps.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  scrubText, scrubOrDrop, scrubFields, formatHits, phiSpans, CREDENTIAL_CLASSES, __detectors,
} from './scrub.mjs';

const has = (r, klass) => r.hits.some((h) => h.class === klass);
const GITHUB_TOKEN = 'ghp_' + 'q'.repeat(36);
const JWT = 'eyJ' + 'hbGciOiJIUzI1NiJ9' + '.' + 'eyJzdWIiOiJmYWtlIn0' + '.' + 'fake_signature_segment';

// --- what every hit carries ---------------------------------------------------------

test('a hit carries class, action, position and a suggestion, and never the matched value', () => {
  const text = 'Ask the book club.\nThe owner is pm.lead@example.test for this page.';
  const r = scrubText(text);
  const h = r.hits.find((x) => x.class === 'email');
  assert.ok(h, 'expected an email hit');
  assert.equal(h.action, 'redact');
  assert.equal(text.slice(h.start, h.start + h.length), 'pm.lead@example.test');
  assert.equal(h.line, 2);
  assert.equal(h.column, 14);
  assert.ok(h.suggestion && h.suggestion.length > 10, 'a suggestion Nova can act on');
  assert.ok(!JSON.stringify(r.hits).includes('pm.lead'), 'no hit field carries the value');
  assert.ok(!formatHits(r.hits).includes('pm.lead'), 'the printed form carries no value');
  assert.match(formatHits(r.hits), /email .*line 2, col 14/);
});

test('positions are on the original text even after earlier redactions', () => {
  const text = 'a@example.test then +44 20 7946 0000 then b@example.test';
  const r = scrubText(text);
  const spans = r.hits.map((h) => text.slice(h.start, h.start + h.length));
  assert.deepEqual(spans, ['a@example.test', '+44 20 7946 0000', 'b@example.test']);
  assert.equal(r.clean, '[REDACTED:email] then [REDACTED:phone] then [REDACTED:email]');
});

// --- redact, do not refuse: contact identifiers -------------------------------------

test('a date, a time, a short number or a long id is not a phone number', () => {
  for (const text of [
    'the dentist is at 2026-10-19 09:14 on the high street',
    'the fete runs 14.10.2026 to 15.10.2026 this year',
    'order 12345678 shipped, and the receipt has 1234 5678 on it',
    'id 00000000-0000-4000-8000-000000000001 is a uuid of digits',
    'version 1.2.3 and build 20261019',
  ]) {
    assert.ok(!has(scrubText(text), 'phone'), text);
  }
});

test('a bare digit run with no identity label is not a national id', () => {
  assert.ok(!has(scrubText('the reference was 4821773091 in the letter about the house move'), 'national-id'));
});

test('email, phone and a national id number are redacted in place and do not refuse', () => {
  for (const [text, klass, raw] of [
    ['contact me at lena.marsh@example.test about the board pack', 'email', 'lena.marsh@example.test'],
    ['call +44 20 7946 0000 after lunch about the board pack', 'phone', '+44 20 7946 0000'],
    ['passport 123456789 is on the form we sent back', 'national-id', '123456789'],
    ['national insurance number 4821 7730 9154 is on the letter', 'national-id', '4821 7730 9154'],
    ['ring 020 7946 0000 for the plumber', 'phone', '020 7946 0000'],
    ['ring (020) 7946-0000 for the plumber', 'phone', '7946-0000'],
  ]) {
    const r = scrubText(text);
    assert.ok(has(r, klass), `${klass} hit`);
    assert.equal(r.refuse, false, `${klass} must not refuse`);
    assert.ok(r.clean.includes(`[REDACTED:${klass}]`));
    assert.ok(!r.clean.includes(raw), `raw ${klass} gone`);
  }
});

// --- refuse: credentials only -------------------------------------------------------

test('credentials refuse: private key, JWT, bearer header, named API keys, card numbers', () => {
  for (const [text, klass] of [
    ['-----BEGIN OPENSSH PRIVATE KEY----- in the old notes', 'private-key'],
    [`the session carried ${JWT} in a header`, 'bearer-jwt'],
    ['send Bearer abcdefghijklmnopqrstuvwxyz0123 with the call', 'bearer-jwt'],
    [`push with ${GITHUB_TOKEN} from the runner`, 'api-key'],
    ['the card 4242424242424242 is on file', 'pan'],
  ]) {
    const r = scrubText(text);
    assert.ok(has(r, klass), `${klass} hit in ${klass}`);
    assert.equal(r.refuse, true, `${klass} refuses`);
    assert.equal(r.drop, true, `${klass} drops for snippet callers`);
    assert.ok(CREDENTIAL_CLASSES.includes(klass));
  }
});

test('a Luhn-invalid 16-digit number is not a card number', () => {
  const r = scrubText('card 4242424242424241 on file');
  assert.ok(!has(r, 'pan'));
});

test('a password assignment refuses even when the value is low-entropy', () => {
  const r = scrubText('password: hunter2 and more text to keep the snippet alive here');
  assert.ok(has(r, 'api-key'));
  assert.equal(r.refuse, true);
  assert.ok(!r.clean.includes('hunter2'));
});

test('a slug- or UUID-shaped value after a credential label still refuses', () => {
  for (const value of ['correct-horse-battery-staple', '0f8b6c2e-4d1a-4b7e-9c3f-2a5d8e1b7c40']) {
    const r = scrubText(`password: ${value} for the kiosk`);
    assert.equal(r.refuse, true, value);
    assert.ok(!r.clean.includes(value), value);
  }
  assert.equal(scrubText('token: e-c5cfc8be-ef0b1a8e59c3 is the cited episode').refuse, false, 'an episode id is an id');
});

test('a plain word after a credential label is redacted, not refused', () => {
  const r = scrubText('Secret: never share the board pack outside the leadership team.');
  assert.equal(r.refuse, false);
  assert.ok(has(r, 'assignment-value'));
  assert.ok(!r.clean.includes('never'), 'the value is still kept out');
});

test('a credential value on the line after its key does not leak', () => {
  for (const text of [
    'token:\n  QRSTUVWXYZ012345678\nsome trailing prose to keep alive',
    'token=ABCDEFGHIJKLMNOP\nQRSTUVWXYZ012345678',
  ]) {
    const r = scrubText(text);
    assert.ok(!r.clean.includes('QRSTUVWXYZ012345678'), 'second-line tail redacted');
    assert.equal(r.refuse, true);
  }
});

// --- entropy only in keyword or assignment context ----------------------------------

test('an opaque token refuses only beside a credential keyword or in an assignment', () => {
  const opaque = 'X7g9Qz2Lp0Vr8Ws4Nt6Hk';
  for (const text of [`the client secret is ${opaque} for the hub`, `set AZURE_CLIENT=${opaque} first`]) {
    const r = scrubText(text);
    assert.ok(has(r, 'high-entropy'), text);
    assert.equal(r.refuse, true, text);
  }
  const bare = scrubText(`The job id was ${opaque} when it fired late, so allow for the delay.`);
  assert.deepEqual(bare.hits, [], 'a bare id in prose passes');
  assert.ok(bare.clean.includes(opaque));
});

test('allowlisted shapes pass even beside a credential keyword', () => {
  for (const value of [
    'e-c5cfc8be-ef0b1a8e59c3', // episode id
    '3f9a2c1d7e8b4a6f0c2d4e6f8a0b1c3d5e7f9a1b', // git SHA
    'v12.4.0-rc.1', // semver
    'cron-fire-delay-up-to-30-min', // kebab slug
    '2026-10-19T08:30:00+08:00', // ISO timestamp
    '0f8b6c2e-4d1a-4b7e-9c3f-2a5d8e1b7c40', // UUID
  ]) {
    const r = scrubText(`the token is ${value} in the log`);
    assert.deepEqual(r.hits, [], value);
  }
});

test('URLs, paths, wiki-links and CLI flags are never entropy-scored', () => {
  const benign = 'token see [[cost-and-autonomy-posture]] and https://github.com/org/repo/blob/main ' +
    'and D:\\work\\src and --dangerously-skip-permissions in prose';
  assert.deepEqual(scrubText(benign).hits, []);
});

// --- PHI: a health term together with an identifier ---------------------------------

test('business health words pass on their own', () => {
  const text = 'Write warm, never clinical. Triage the patient admission backlog with the ward ' +
    'team before the discharge review, and keep the clinical dashboards in the Thursday pack.';
  const r = scrubText(text);
  assert.deepEqual(r.hits, []);
  assert.equal(r.clean, text);
});

test('a health term in the same sentence as an identifier is redacted as one span', () => {
  const text = 'Board pack is due Friday. Mr Tom Okoro was diagnosed with diabetes last month. Book the room.';
  const r = scrubText(text);
  const h = r.hits.find((x) => x.class === 'phi');
  assert.ok(h, 'expected a phi hit');
  assert.equal(h.action, 'redact');
  assert.equal(text.slice(h.start, h.start + h.length), 'Mr Tom Okoro was diagnosed with diabetes last month.');
  assert.equal(r.refuse, false);
  assert.equal(r.clean, 'Board pack is due Friday. [REDACTED:phi] Book the room.');
});

test('identifiers that pair with a health term: name, MRN, national id, phone, email, date of birth', () => {
  for (const sentence of [
    'Patient Lena reported new symptoms at the clinic.',
    'MRN 00482913 is on insulin.',
    'Passport 123456789 has hypertension.',
    'Call +44 20 7946 0000 about her chemotherapy schedule.',
    'Her oncology referral went to someone@example.test yesterday.',
    'DOB 1961-03-14, allergic to penicillin.',
  ]) {
    assert.equal(phiSpans(sentence).length, 1, sentence);
    assert.ok(has(scrubText(sentence), 'phi'), sentence);
  }
  for (const sentence of [
    'The diabetes programme dashboard ships in Q4.',
    'Email pm.lead@example.test the reading list.',
    'Dr Okoro presented the oncology module to the board.',
  ]) {
    assert.deepEqual(phiSpans(sentence), [], sentence);
  }
});

test('a sentence wrapped onto the next line is still one sentence; a list item is its own', () => {
  assert.equal(phiSpans('Note that Mr Tom Okoro\nwas diagnosed with diabetes in May.').length, 1);
  assert.deepEqual(phiSpans('- Mr Tom Okoro leads the pilot\n- the diabetes module ships in May'), []);
});

test('a reference to the owner pairs with a health term: the owner, Owner', () => {
  for (const sentence of [
    'the owner is managing hypertension.',
    "the owner's blood pressure was high on Monday.",
    'The owner started a new medication.',
    'Owner mentioned symptoms after the flight.',
  ]) {
    assert.equal(phiSpans(sentence).length, 1, sentence);
    assert.ok(has(scrubText(sentence), 'phi'), sentence);
  }
  assert.deepEqual(phiSpans('the owner wants clinical tone in the audit summary.'), [], 'business words about the owner pass');
});

test('first person counts as the owner only in the owner\'s own turn', () => {
  const own = JSON.parse(readFileSync(join(import.meta.dirname, 'fixtures', 'memory', 'scrub', 'cases.json'), 'utf8')).phiOwnTurn;
  for (const sentence of own.redacted) {
    assert.equal(phiSpans(sentence, { ownTurn: true }).length, 1, sentence);
    assert.ok(has(scrubText(sentence, { ownTurn: true }), 'phi'), sentence);
    assert.deepEqual(phiSpans(sentence), [], `not the owner's turn: ${sentence}`);
  }
  for (const sentence of own.passes) assert.deepEqual(phiSpans(sentence, { ownTurn: true }), [], sentence);
});

test('phiSpans gives start and length on the original text', () => {
  const text = 'Fine.\nMs Lee has asthma.';
  assert.deepEqual(phiSpans(text), [{ start: 6, length: 18 }]);
});

test('an MRN is redacted even without a health term', () => {
  const r = scrubText('mrn X7g9Qz2Lp0Vr8Ws4Nt6Hk and some surrounding prose here for ratio');
  assert.ok(has(r, 'mrn'));
  assert.equal(r.refuse, false);
  assert.ok(!r.clean.includes('X7g9Qz2Lp0Vr8Ws4Nt6Hk'));
});

// --- fields: a note's description and body, and fixed fields ------------------------

test('scrubFields redacts each field on its own and names the field in each hit', () => {
  const r = scrubFields([
    { field: 'description', text: 'Ask pm.lead@example.test' },
    { field: 'body', text: 'Line one.\nCall +44 20 7946 0000.' },
  ]);
  assert.equal(r.refuse, false);
  assert.deepEqual(r.clean, ['Ask [REDACTED:email]', 'Line one.\nCall [REDACTED:phone].']);
  assert.deepEqual(r.hits.map((h) => [h.field, h.class, h.line]), [['description', 'email', 1], ['body', 'phone', 2]]);
  assert.match(formatHits(r.hits), /email in description at line 1, col 5 \(redacted\)/);
});

test('a hit in a fixed field cannot be redacted, so it refuses', () => {
  const r = scrubFields([{ field: 'slug', text: 'passport-123456789', fixed: true }, { field: 'body', text: 'fine' }]);
  assert.equal(r.refuse, true);
  const h = r.hits.find((x) => x.field === 'slug');
  assert.equal(h.action, 'refuse');
  assert.match(formatHits(r.hits), /national-id in slug .*\(refused\)/);
});

// --- snippet callers: capture, recall, the Night-loop scan --------------------------

test('a snippet that is almost all redaction drops; a useful one survives', () => {
  assert.equal(scrubText('a@b.com x').drop, true);
  assert.equal(scrubText('contact me at lena.marsh@example.test').drop, false);
});

test('scrubOrDrop returns null exactly when the snippet drops', () => {
  assert.equal(scrubOrDrop('-----BEGIN RSA PRIVATE KEY-----'), null);
  assert.ok(scrubOrDrop('contact me at lena.marsh@example.test').includes('[REDACTED:email]'));
});

// --- failure modes ------------------------------------------------------------------

test('oversize input refuses and drops without scanning', () => {
  const r = scrubText('1'.repeat(60000));
  assert.equal(r.drop, true);
  assert.equal(r.refuse, true);
  assert.equal(r.clean, '');
  assert.ok(has(r, 'oversize-input'));
});

test('an internal fault refuses and drops, and never throws', () => {
  const det = __detectors.CONTROL_A[0];
  const originalExec = det.re.exec;
  det.re.exec = function () { throw new Error('boom'); };
  try {
    let r;
    assert.doesNotThrow(() => { r = scrubText('any input at all'); });
    assert.equal(r.drop, true);
    assert.equal(r.refuse, true);
    assert.equal(r.clean, '');
    assert.ok(has(r, 'scrub-error'));
  } finally {
    det.re.exec = originalExec;
  }
});

test('malformed inputs do not throw', () => {
  for (const v of [null, undefined, 12345, { a: 1 }, [1, 2, 3]]) assert.doesNotThrow(() => scrubText(v));
  assert.deepEqual(scrubText(null), { clean: '', hits: [], drop: false, refuse: false });
});
