// memory-cues.test.mjs — the ruling cue's lists (state/hooks/memory-cues.mjs).
// Run: node --test state/hooks/memory-cues.test.mjs  (or: node state/hooks/test-all.mjs)
//
// Pure: the cue lists against invented phrases. A cue that fires on ordinary speech would teach
// Nova to ignore it, so the near misses matter as much as the hits. The hook's use of the cue (the
// owner's turns only, before the trivial check, its own event) is pinned in inject.test.mjs.

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { cueClasses, CUE_LINES } from './memory-cues.mjs';

test('standing phrases cue a save', () => {
  for (const m of ['From now on, copy Lena on club mail.', 'Going forward, use the new template.', 'Remember that Tom is away in December.',
    'Remember this: the venue is the east wing.', 'FROM NOW ON the brief goes at seven']) {
    assert.deepEqual(cueClasses(m), ['standing'], m);
  }
});

test('repeat phrases cue a check of the note that failed', () => {
  for (const m of ['I already told you the pier is north.', 'I just said that.', 'I told you, it is the north pier.', 'As I said, the north pier.',
    'How many times must I say it?', "I've said it twice now.", 'I’ve said it twice now.', 'I   told\nyou so']) {
    assert.deepEqual(cueClasses(m), ['repeat'], m);
  }
});

test('both cues, in order, when both apply', () => {
  assert.deepEqual(cueClasses('As I said, from now on the brief goes at seven.'), ['standing', 'repeat']);
});

test('ordinary speech is no cue', () => {
  for (const m of ['try again', 'remind me again tomorrow', 'make the server always-on', 'never mind', 'stop the timer',
    'I told Tom about it', 'tell your team', 'do you remember the venue?', 'I said no to the vendor', 'as it said in the mail',
    'many times over', 'the remembrance day service', 'I told youngsters', 'going for wards',
    // A one-off reminder request is not a standing ruling (review 1 m8).
    'remember to call Tom tomorrow', 'Remember to bring the charger.', '', null, undefined]) {
    assert.deepEqual(cueClasses(m), [], String(m));
  }
});

test('each class has its one line', () => {
  assert.equal(CUE_LINES.standing, 'Memory | This message may hold a standing ruling. If it does, save it with /remember before you go on.');
  assert.equal(CUE_LINES.repeat, 'Memory | This may be a repeat. Find the note that should have covered it (/recall), then sharpen it, supersede it or save one, before you reply.');
});
