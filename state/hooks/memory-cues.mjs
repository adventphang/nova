// memory-cues.mjs — the ruling cue: a nudge to save at the first statement.
//
// The commonest save misses are rulings the owner gives once, in passing, that Nova never saves,
// and the commonest repeats are rulings the owner has to give again. A short list of
// high-precision phrases catches the two moments a model most often lets slide: the owner says
// the rule is standing ("from now on"), or says they have said it before ("I told you"). On the
// owner's authenticated turns the push hook (inject.mjs) checks their words against it and, on a
// match, puts one line in front of Nova: save it now, or find the note that failed and fix it.
// The cue is a nudge, never a save: only /remember writes a note, through every gate.
//
// The list is lean on purpose. A cue that fires on ordinary speech ("try again", "remind me
// again") would teach Nova to ignore it, so each phrase needs a word that marks a rule or a
// restatement, and the fixtures hold the near misses (inject.test.mjs).
//
// Exports:
//   cueClasses(text) -> ['standing'?, 'repeat'?]   which cues the words carry, in that order
//   CUE_LINES        -> { standing, repeat }        the line each class puts in front of Nova
//   STANDING_CUES, REPEAT_CUES                      the patterns, for the tests
//
// Pure: no I/O. Node built-ins only. British English in prose and comments; American English in
// identifiers.

export const STANDING_CUES = Object.freeze([
  /\bfrom now on\b/,
  /\bgoing forward\b/,
  // Not `remember to`: "remember to call Tom tomorrow" is a one-off reminder, not a ruling.
  /\bremember (?:that|this)\b/,
]);

export const REPEAT_CUES = Object.freeze([
  /\bi (?:already|just) (?:told|said)\b/,
  /\bi told you\b/,
  /\bas i said\b/,
  /\bhow many times\b/,
  /\bi've said\b/,
]);

export const CUE_LINES = Object.freeze({
  standing: 'Memory | This message may hold a standing ruling. If it does, save it with /remember before you go on.',
  repeat: 'Memory | This may be a repeat. Find the note that should have covered it (/recall), then sharpen it, supersede it or save one, before you reply.',
});

// Lower case, curly apostrophes made straight, runs of whitespace made one space.
function normalise(text) {
  return String(text || '').toLowerCase().replace(/[‘’ʼ]/g, "'").replace(/\s+/g, ' ');
}

export function cueClasses(text) {
  const t = normalise(text);
  const out = [];
  if (STANDING_CUES.some((re) => re.test(t))) out.push('standing');
  if (REPEAT_CUES.some((re) => re.test(t))) out.push('repeat');
  return out;
}
