// scrub.precision.test.mjs — the scrub as Nova meets it: a /remember save run as a process.
// Run: node --test state/hooks/scrub.precision.test.mjs
//
// Drives `apply.mjs --remember` against a throwaway store and
// state folder through the documented env overrides, and asserts only on what it prints and
// writes. The labelled cases are fixtures/memory/scrub/cases.json (reconstructed, no real
// values; see its README). Fake credentials are built here at run time.
// node:test + node:assert only.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { testTemp } from './test-temp.mjs';

const HERE = import.meta.dirname;
const CASES = JSON.parse(readFileSync(join(HERE, 'fixtures', 'memory', 'scrub', 'cases.json'), 'utf8'));

// Fake credentials, assembled so no file holds one.
const FAKES = {
  GITHUB_TOKEN: 'ghp_' + 'q'.repeat(36),
  JWT: 'eyJ' + 'hbGciOiJIUzI1NiJ9' + '.' + 'eyJzdWIiOiJmYWtlIn0' + '.' + 'fake_signature_segment',
  OPAQUE: 'X7g9Qz2Lp0' + 'Vr8Ws4Nt6Hk',
  AWS_KEY_ID: 'AKIA' + 'FAKE'.repeat(3) + '0000',
};
const expand = (s) => s.replace(/\{\{([A-Z_]+)\}\}/g, (_, k) => FAKES[k]);

function world() {
  const root = testTemp('nova-scrub-');
  const store = join(root, 'memory');
  const stateDir = join(root, 'state');
  mkdirSync(join(store, 'episodic'), { recursive: true });
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(store, 'MEMORY.md'), '# Memory Index\n');
  return { root, store, stateDir };
}

// A save carries the required fields (formats §3.2); the cases name only what they test.
const DEFAULTS = { kind: 'lesson', subject: 'scrub-precision', routed_to: 'memory' };

function remember(w, input) {
  return spawnSync(process.execPath, [join(HERE, 'apply.mjs'), '--remember', '-', '--date', '2026-10-19'], {
    encoding: 'utf8',
    input: JSON.stringify({ ...DEFAULTS, ...input }),
    env: { ...process.env, NOVA_STORE: w.store, NOVA_STATE_DIR: w.stateDir, NOVA_TRANSCRIPT_DIR: w.root, NOVA_NO_COMMIT: '1' },
  });
}

const note = (w, slug) => readFileSync(join(w.store, `${slug}.md`), 'utf8');
const review = (w) => (existsSync(join(w.stateDir, 'memory-review.md')) ? readFileSync(join(w.stateDir, 'memory-review.md'), 'utf8') : '');
// class, field, line and column, the action, then a suggestion.
const reported = (klass, action) => new RegExp(`${klass} in \\w+ at line \\d+, col \\d+ \\(${action}\\): \\S+`);

// --- every lookalike saves ---------------------------------------------------------

for (const c of CASES.lookalikes) {
  test(`a lookalike saves: ${c.slug} (looks like ${c.looksLike.join(', ')})`, () => {
    const w = world();
    const res = remember(w, c.input);
    assert.equal(res.status, 0, res.stdout);
    assert.match(res.stdout, new RegExp(`remember: saved ${c.slug} \\(add\\)`));
    const saved = note(w, c.slug);
    assert.match(saved, new RegExp(`^name: ${c.slug}$`, 'm'));
    for (const klass of c.expectRedacted) {
      assert.ok(saved.includes(`[REDACTED:${klass}]`), `${klass} redacted in the note`);
      assert.match(res.stdout, reported(klass, 'redacted'));
    }
    if (c.expectRedacted.length === 0) {
      assert.ok(!saved.includes('[REDACTED:'), 'nothing redacted');
      assert.doesNotMatch(res.stdout, /redacted/);
    }
  });
}

test('the book club case keeps the address out of the note, the index and the output', () => {
  const c = CASES.lookalikes.find((x) => x.slug === 'book-club-page-tracking');
  const w = world();
  const res = remember(w, c.input);
  assert.equal(res.status, 0, res.stdout);
  for (const text of [note(w, c.slug), readFileSync(join(w.store, 'MEMORY.md'), 'utf8'), res.stdout]) {
    assert.ok(!text.includes('pm.lead@example.test'));
  }
  assert.ok(note(w, c.slug).includes('book-club-2027-Xq8Lm2Pz7Wk'), 'the bare document slug is kept');
});

for (const c of CASES.mustPass) {
  test(`must pass untouched: ${c.name}`, () => {
    const w = world();
    const res = remember(w, c.input);
    assert.equal(res.status, 0, res.stdout);
    assert.match(res.stdout, new RegExp(`remember: saved ${c.input.slug} \\(add\\) as lesson, self$`, 'm'));
    assert.ok(note(w, c.input.slug).includes(c.input.body), 'the body is saved verbatim');
  });
}

// --- seeded credentials are refused -------------------------------------------------

for (const c of CASES.credentials) {
  test(`a seeded credential is refused: ${c.name} (${c.class})`, () => {
    const secret = expand(c.secret);
    const w = world();
    const res = remember(w, {
      slug: 'seeded-credential', rule: 'Keep the backup export steps in the house notes', type: 'reference',
      body: expand(c.body.replace('{{SECRET}}', c.secret)),
    });
    assert.equal(res.status, 3, res.stdout);
    assert.match(res.stdout, /remember: NOT saved — applier scrub refused the write: /);
    assert.match(res.stdout, reported(c.class, 'refused'));
    assert.match(res.stdout, /in body at line 1, col \d+/);
    assert.ok(!res.stdout.includes(secret), 'the output never carries the value');
    assert.equal(existsSync(join(w.store, 'seeded-credential.md')), false, 'nothing written');
    assert.ok(!review(w).includes(secret), 'the review queue never carries the value');
    assert.match(review(w), new RegExp(`seeded-credential — applier scrub refused the write: ${c.class}`));
  });
}

// --- seeded identifier-plus-health text is redacted --------------------------------

for (const c of CASES.phi) {
  test(`seeded identifier-plus-health text is redacted and the note saved: ${c.name}`, () => {
    const w = world();
    const res = remember(w, { slug: 'rota-review-slots', rule: 'Keep rota reviews on Tuesdays', type: 'feedback', body: c.body });
    assert.equal(res.status, 0, res.stdout);
    assert.match(res.stdout, /remember: saved rota-review-slots \(add\) as lesson, self; redacted: /);
    assert.match(res.stdout, reported('phi', 'redacted'));
    const saved = note(w, 'rota-review-slots');
    assert.ok(saved.includes('[REDACTED:phi]'));
    for (const word of c.identifying) {
      assert.ok(!saved.includes(word), `${word} kept out of the note`);
      assert.ok(!res.stdout.includes(word), `${word} kept out of the output`);
    }
  });
}

test('a redaction is reported where it sits: the field, line and column of Nova\'s own text', () => {
  const w = world();
  const res = remember(w, {
    slug: 'rota-review-slots', rule: 'Keep rota reviews on Tuesdays',
    body: 'Keep rota reviews on Tuesdays.\nAsk the first-aid lead at lead@example.test for the list.',
  });
  assert.equal(res.status, 0, res.stdout);
  assert.match(res.stdout, /email in body at line 2, col 27 \(redacted\): an email address was redacted: name the person or the role instead/);
});

// --- slugs and schema fields ------------------------------------------------------

test('slugs with digits and business words save; a slug that holds a card number is refused', () => {
  for (const slug of ['cron-fire-delay-up-to-30-min', 'patient-admission-rota']) {
    const w = world();
    const res = remember(w, { slug, rule: 'A cron can fire up to half an hour late' });
    assert.equal(res.status, 0, `${slug}: ${res.stdout}`);
  }
  const w = world();
  const res = remember(w, { slug: '4242424242424242', rule: 'A cron can fire up to half an hour late' });
  assert.equal(res.status, 3, res.stdout);
  assert.match(res.stdout, /pan in slug at line 1, col 1 \(refused\)/);
  assert.ok(!res.stdout.includes('4242424242424242'));
});

test('an opaque id in plain prose saves; beside a credential word it is refused', () => {
  const w = world();
  const ok = remember(w, { slug: 'late-cron', rule: 'A cron can fire late', body: `The job id was ${FAKES.OPAQUE} when it fired late.` });
  assert.equal(ok.status, 0, ok.stdout);
  assert.ok(note(w, 'late-cron').includes(FAKES.OPAQUE));
  const bad = remember(world(), { slug: 'late-cron', rule: 'A cron can fire late', body: `The job token is ${FAKES.OPAQUE} today.` });
  assert.equal(bad.status, 3, bad.stdout);
  assert.match(bad.stdout, reported('high-entropy', 'refused'));
});

test('a save citing a real-shaped episode id is not refused for the id', () => {
  const w = world();
  const id = 'e-c5cfc8be-ef0b1a8e59c3';
  const res = remember(w, {
    slug: 'parcel-watch-courier', rule: 'Widen the parcel watch to include courier mail',
    body: `Widen the parcel watch to include courier mail. Seen in episode ${id}.`,
  });
  assert.equal(res.status, 0, res.stdout);
  assert.match(res.stdout, /^remember: saved parcel-watch-courier \(add\) as lesson, self$/m);
  assert.ok(note(w, 'parcel-watch-courier').includes(`Seen in episode ${id}.`), 'the id is kept as written');
});
