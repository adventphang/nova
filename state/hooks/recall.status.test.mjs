// recall.status.test.mjs — a retired note must not come back from /recall.
//
// A note is retired automatically once a merged file fix supersedes it (apply.mjs
// markSuperseded). The note stays on disk for git, but recall is a read path to the store
// and must not surface it as current guidance. Drives the REAL recall.mjs over a THROWAWAY
// store (NOVA_STORE); never touches the live store.
//
// Run: node --test state/hooks/recall.status.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { markSuperseded } from './apply.mjs';
import { testTemp } from './test-temp.mjs';
import { makeNote } from './memory-test-world.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const RECALL = join(HERE, 'recall.mjs');

function recall(store, ...query) {
  const res = spawnSync(process.execPath, [RECALL, ...query], {
    encoding: 'utf8',
    env: { ...process.env, NOVA_STORE: store },
  });
  return res.stdout || '';
}

test('recall skips a superseded or quarantined note and still returns the active one', () => {
  const store = testTemp('nova-recall-status-');
  try {
    const note = (name, status) => makeNote(name, { status, description: 'Zebrafish tank rule.', body: 'Zebrafish rule: always water the zebrafish tank.' });
    writeFileSync(join(store, 'active-note.md'), note('active-note', 'active'), 'utf8');
    writeFileSync(join(store, 'quarantined-note.md'), note('quarantined-note', 'quarantined'), 'utf8');
    // The retired note is produced by the real writer.
    const live = makeNote('retired-note', { description: 'Old zebrafish tank rule.', body: 'Zebrafish rule: never water the zebrafish tank.' });
    writeFileSync(join(store, 'retired-note.md'), markSuperseded(live, '2026-10-03'), 'utf8');
    assert.match(readFileSync(join(store, 'retired-note.md'), 'utf8'), /status: superseded/);

    const out = recall(store, 'zebrafish');
    assert.match(out, /# active-note /, 'the active note is returned');
    assert.ok(!out.includes('retired-note'), 'a superseded note is not returned');
    assert.ok(!out.includes('quarantined-note'), 'a quarantined note is not returned');
    assert.ok(!out.includes('never water'), 'the retired rule text is not returned');
  } finally {
    rmSync(store, { recursive: true, force: true });
  }
});

test('recall reports no match when the only matching note is superseded', () => {
  const store = testTemp('nova-recall-status-');
  try {
    const raw = makeNote('only-note', { description: 'Pelican feeding.', body: 'Pelican rule: feed the pelican.' });
    writeFileSync(join(store, 'only-note.md'), markSuperseded(raw, '2026-10-03'), 'utf8');
    assert.match(recall(store, 'pelican'), /No memory matches for: pelican/);
  } finally {
    rmSync(store, { recursive: true, force: true });
  }
});
