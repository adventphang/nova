---
description: Memory health line for the last 7 days: is memory saving, recalling and staying clean? (read-only)
allowed-tools: Bash(node:*)
---

!`node "$CLAUDE_PROJECT_DIR/state/hooks/memory-health.mjs"`

The line above is your memory's health over the last 7 days (`docs/memory/formats.md` §12.6). It
reads:

- **saves**: notes saved, by provenance; {{OWNER_NAME}}'s rulings by anchor (`transcript`,
  `episode`). `in git` appears when the store's history counts a different number.
- **save misses** (`missed`, `late`, `repeat`): rulings {{OWNER_NAME}} gave that no note held, or
  that were saved only after they said them again; `repeat` here is a finding they restated
  while it still waited for a save. **retrieval misses** (`repeat`): a note held the ruling, and
  they had to repeat it anyway. Both come from the nightly detector's verdict ledger.
- **redacted** and **refused**, by class: the scrub, the authority check, the influence cap, the
  core budget, and test overrides refused against the live store (`live-override`).
- **REPORT** against saves: how often a save had to be reported to {{OWNER_NAME}}.
- expiries, retirements (merges included), closes and supersedes; **core** against its 30-line,
  1,500-token budget; the **rulings** sheet against its 200-line, 12,000-token budget; the
  **review queue**, its oldest item and the lines you dismissed (security lines, counted apart,
  have each gone to the digest in full); **injections** by path (message, read, Door,
  compaction, peer) and their precision; the **cues** (standing and repeat) the hook put in
  front of you; and the old episode days retention kept last night, by reason.

Levels:

- **GREEN**: nothing needs you.
- **AMBER**: core is over budget, the rulings sheet is 80% full or over its budget (route
  rulings to their files: `state/memory-garden.md`), a review item is more than 14 days old,
  `state/memory-missed.md` holds a finding more than a day old (save it), the detector is
  behind, a step of last night's job failed or was skipped, or a night was missed. The reason
  leads the line and names the step.
- **RED**: the alert, when this week has misses and no saves: memory is not catching what
  {{OWNER_NAME}} says, so read `state/memory-missed.md` and save what it lists. Also RED: the
  same step of the nightly job failed two nights running, or three nights were missed. Fix the
  step it names.

Run this way, it writes only one trend record to `state/memory-health.log`. The nightly job runs
it with `--digest`, which also puts an AMBER or RED line in `state/pending-digest.md` for the
morning brief; a GREEN night reaches no one. When {{OWNER_NAME}} asks, give them the line as it
is. Never quote note contents to them.
