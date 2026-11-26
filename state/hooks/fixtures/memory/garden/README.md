# Gardener proposal fixtures

Recorded model answers for `garden.mjs record-merges`, in the shape the nightly subagent writes
to `state/.memory-garden.<date>.part-<n>.proposals.json` (formats §12.3). The notes they name
are built by `garden-merges.test.mjs`. Every name is invented.

| File | Case |
|---|---|
| `near-duplicate.proposals.json` | Two of Nova's notes saying the same thing: one MERGE, nothing lost |
| `newer-ruling.proposals.json` | Two of the owner's rulings that disagree, saved weeks apart: superseded silently |
| `recent-conflict.proposals.json` | Two of the owner's rulings on call hours. The test sets their save times: the newer supersedes silently at any age; when code can't order them, both under 14 days old go to Ask the owner, and older ones to Contradicts a note |
| `invalid.proposals.json` | Proposals code must reject: cross-subject, unknown or unshown notes, the influence cap, the wrong order, a lossy or reworded merge, a foreign op |
