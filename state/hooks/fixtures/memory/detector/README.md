# Detector golden set

The missed-save detector's golden world (`docs/memory/formats.md` §12.2, §12.7).
`detect.test.mjs` builds it day by day and runs `capture.mjs` and `detect.mjs` against it as
processes.

- `world.json` is a fortnight of invented incidents: one main-session transcript (the owner's
  Telegram, queued and Claude app turns, Nova's replies, and on 7 Oct a tool result and a
  message from another chat that try to plant a ruling), the memory store's seed notes and the
  day's `remember:` saves, and the commits to Nova's repo. A turn's `uuid` fixes
  its episode id, `e-c0ffee05-<first 12 hex of the uuid>`.
- `verdicts/<date>.json` stands in for the model: the verdicts a judge should return for that
  day, in the exact shape `record` reads. The suite never calls a live model.
- `expected.json` is what `record` must make of them, written by hand: each day's ledger counts
  and the exact lines of its section in `memory-missed.md`. Its `repeat_slugs` are the notes a
  repeat names in that section; the ledger itself holds no slug. Its `incident` days must agree with
  the verdicts in `../golden/cases.json`. The one-off days (10, 14 and 19 Oct) get no section; 12 Oct
  holds the weekly backup report stalling again, beside two one-off rounds.

Nothing here is real. Every name, message and value is invented.

**Add a day for every new miss.** Add the day to `world.json`, its verdicts to `verdicts/`, and
what the list and the ledger should show to `expected.json`; add the incident to the golden set
too.
