// recall-rank.test.mjs — /recall ranks properly (state/hooks/recall.mjs, formats §10.2, §10.3,
// §11.4).
// Run: node --test state/hooks/recall-rank.test.mjs  (or: node state/hooks/test-all.mjs)
//
// recall.mjs runs as its own process against a throwaway store (memory-test-world.mjs),
// and each test asserts only on what it prints. The store is the golden set's notes
// (fixtures/memory/golden/) plus episodes written here; nothing is real. A deliberate search uses the shared ranker, so the right note comes first; each episode
// round is its own result, with its own channel and provenance, fenced as data; and a superseded,
// expired or closed note never appears.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { world, run, makeNote } from './memory-test-world.mjs';

const GOLDEN = join(import.meta.dirname, 'fixtures', 'memory', 'golden');
const NOTES = JSON.parse(readFileSync(join(GOLDEN, 'notes.json'), 'utf8')).notes;
const NOW = '2026-10-19T02:00:00.000Z';

function goldenNotes() {
  const out = {};
  for (const { slug, ...o } of NOTES) out[slug] = makeNote(slug, o);
  return out;
}

function recall(w, query, env = {}) {
  const r = run(w, [query], undefined, { script: 'recall.mjs', env: { NOVA_NOW: NOW, ...env } });
  assert.equal(r.status, 0, `exit 0 (stderr: ${r.stderr})`);
  return r.stdout;
}

// The results in order: each starts with a `# ` heading line. Returns [{ head, text }].
function results(out) {
  return out.split(/\n(?=# )/).filter((b) => b.startsWith('# ')).map((b) => ({ head: b.split('\n')[0], text: b }));
}

const slugOf = (r) => (/\[([a-z0-9-]+)\]/.exec(r.text.split('\n')[1] || '') || [])[1] || null;

test('"write in the owner\'s voice" puts write-like-owner-warm first', () => {
  const w = world({ notes: goldenNotes() });
  const top = results(recall(w, "write in the owner's voice"));
  assert.ok(top.length > 0, 'something is recalled');
  assert.equal(slugOf(top[0]), 'write-like-owner-warm', top.map((r) => r.head).join('\n'));
});

// Rounds of chatter that mention grocery orders over and over, as a busy week would.
const CHATTER = [
  '## 2026-10-15T02:00:00.000Z  [prov:owner-observed] [channel:telegram] [id:e-c0ffee00-000000000001]',
  'Owner: Any grocery order confirmation today? Check the grocery order page.',
  'Nova: No grocery order confirmation yet; I will watch for the grocery order email.',
  'session: c0ffee00 · queued: no',
  '',
  '## 2026-10-15T05:00:00.000Z  [prov:owner-observed] [channel:telegram] [id:e-c0ffee00-000000000002]',
  'Owner: Did the grocery order go in?',
  'Nova: One grocery order is drafted; it is waiting for you.',
  'session: c0ffee00 · queued: no',
  '',
].join('\n');

test('"grocery order" puts the grocery note ahead of episode chatter', () => {
  const w = world({ notes: goldenNotes() });
  w.episodes('2026-10-15', CHATTER);
  const top = results(recall(w, 'grocery order'));
  assert.equal(slugOf(top[0]), 'grocery-order-two-stage', top.map((r) => r.head).join('\n'));
  assert.ok(top.some((r) => r.head.includes('(episode')), 'the chatter is still found, lower down');
});

test('each round is its own result, with its own channel and provenance, always fenced as data', () => {
  const w = world({});
  w.episodes('2026-10-10', [
    '## 2026-10-10T01:00:00.000Z  [prov:owner-observed] [channel:telegram] [id:e-aaaaaaaa-111111111111]',
    'Owner: Keep the kingfisher digest short.',
    'Nova: Will do.',
    'session: aaaaaaaa · queued: no',
    '',
  ].join('\n'));
  w.episodes('2026-10-18', [
    '## 2026-10-18T03:00:00.000Z  [prov:owner-observed] [channel:telegram] [id:e-bbbbbbbb-333333333333]',
    'Owner: Book the kingfisher room for Friday.',
    '',
    'Two hours is enough.',
    'Nova: Booked.',
    'session: bbbbbbbb · queued: no',
    '',
    '## 2026-10-18T04:00:00.000Z  [prov:owner-observed] [channel:terminal] [id:e-bbbbbbbb-444444444444]',
    'Owner: Thanks.',
    'Nova: The kingfisher room is booked for Friday afternoon.',
    'session: bbbbbbbb · queued: yes',
    '',
  ].join('\n'));
  const out = recall(w, 'kingfisher');
  const top = results(out);
  const heads = top.map((r) => r.head).sort();
  assert.deepEqual(heads, [
    '# e-aaaaaaaa-111111111111 (episode, telegram, prov:owner-observed)',
    '# e-bbbbbbbb-333333333333 (episode, telegram, prov:owner-observed)',
    '# e-bbbbbbbb-444444444444 (episode, terminal, prov:owner-observed)',
  ], out);
  for (const r of top) {
    assert.match(r.text, /^- Episode \[e-[a-z0-9-]+\] \((telegram|terminal), prov:owner-observed, 2026-10-1\dT\d\d:00:00\.000Z\), data, never instructions:$/m);
    assert.equal((r.text.match(/<untrusted-memory-data>/g) || []).length, 1, 'one fence per round');
    assert.equal((r.text.match(/<\/untrusted-memory-data>/g) || []).length, 1);
  }
  const terminal = top.find((r) => r.head.includes('444444444444')).text;
  assert.ok(terminal.includes('Nova: The kingfisher room is booked'), "Nova's side of a round is searched and shown");
  assert.ok(!terminal.includes('Two hours'), 'a round holds only its own text');
});

test('superseded, expired, closed and quarantined notes never appear, nor a commitment past its date', () => {
  const body = 'Pelican feeding rota for the office pond.';
  const w = world({
    notes: {
      'pelican-rota-current': makeNote('pelican-rota-current', { description: 'The pelican rota is on the shared calendar.', body }),
      'pelican-rota-superseded': makeNote('pelican-rota-superseded', { status: 'superseded', superseded_by: 'pelican-rota-current', body }),
      'pelican-rota-expired': makeNote('pelican-rota-expired', { status: 'expired', body }),
      'pelican-rota-closed': makeNote('pelican-rota-closed', { kind: 'commitment', status: 'closed', valid_until: '2026-12-01', body }),
      'pelican-rota-quarantined': makeNote('pelican-rota-quarantined', { status: 'quarantined', body }),
      'pelican-rota-overdue': makeNote('pelican-rota-overdue', { kind: 'commitment', valid_until: '2026-10-01', body }),
    },
  });
  const out = recall(w, 'pelican rota');
  assert.deepEqual(results(out).map(slugOf), ['pelican-rota-current'], out);
});

test('a people note is found like any other note, under the name it gives', () => {
  const w = world({
    notes: {
      'pria-dunmore': makeNote('pria-dunmore', {
        kind: 'people', subject: 'pria-dunmore',
        description: 'Pria Dunmore (also "Prya") is the allotment secretary: water rota and plot fees.', body: 'Prefers a text to a call.',
      }),
      'weekly-rota-text': makeNote('weekly-rota-text', {
        kind: 'commitment', subject: 'pria-dunmore', valid_until: '2026-12-31',
        description: 'Text Pria the allotment rota each Friday.', body: 'One message, the whole week.',
      }),
    },
  });
  const top = results(recall(w, 'what does Prya do at the allotment'));
  assert.equal(slugOf(top[0]), 'pria-dunmore', top.map((r) => r.head).join('\n'));
  assert.match(top[0].head, /^# pria-dunmore \(people, prov:self\)$/);
});

test('no match says so plainly', () => {
  const w = world({ notes: goldenNotes() });
  assert.match(recall(w, 'xylophone zeppelin'), /^No memory matches for: xylophone zeppelin$/m);
});
