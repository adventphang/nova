# Golden set

The labelled retrieval misses that calibrate the push ranker (`docs/memory/formats.md` §12.7).
`memory-rank.test.mjs` checks the ranker against them through its API, and `inject.test.mjs`
sends each message through the hook as a process.

- `cases.json` holds the cases. Each one is the owner's message, with its `channel`, the note
  that should reach the top 3 (`expect`), and the verdict the missed-save detector should give
  it (`verdict`). `trivial` lists messages that must inject nothing. `belowThreshold` lists real
  questions that no note bears on, so they test the score threshold rather than the trivial
  check.
- `notes.json` is the store the cases rank against: the note each case expects, plus distractors
  shaped like a working store (near neighbours on the same subjects among them), a superseded
  note, an expired commitment and a core note. Each entry is a slug plus frontmatter overrides
  for `makeNote()` in `memory-test-world.mjs`.

Nothing here is real: every name, place and value is invented.

**Add a case for every new miss.** Write the owner's message as they sent it, minus anything
real, add the note that should have surfaced to `notes.json` (or name an existing one), and run
both suites. If the case fails, fix the note's hook or the ranker. Change the threshold in
`memory-rank.mjs` only with every case and every trivial and below-threshold line still green.
