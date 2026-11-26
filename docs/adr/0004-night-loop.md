# 4. The Night loop

## Status

Accepted.

## Context

An assistant that makes the same mistake twice is tiring; one that needs its owner to file every
fix is not much of an assistant. Each day leaves evidence of what went wrong: tool errors, the
owner's corrections, manual work done again and again, and changes the owner asked for "tonight".
A memory note that says "do it differently next time" is weak: the file that produced the
behaviour still says the old thing, and the note competes with it.

## Decision

Every night, after the memory job, Nova runs the **Night loop** in her main session during
Off-hours:

1. **Lessons.** A scan of the day's transcripts, the queued requests and the memory gardener's
   "contradicts a file" findings yields candidate Lessons. At most five a night are taken, Repeat
   lessons (a fix that did not stick) first; the rest roll over.
2. **Fix the governing file.** Each Lesson is routed: closed, a morning item (a preference to save,
   a question, something only the owner can do), a Gate item (a Door, or a change to the guarded
   set), or a pipeline that fixes the file whose instructions produced the behaviour.
3. **Review until green.** Each pipeline runs `nova-ship-it`: a worktree, a builder, then fresh
   reviewers round after round until none raises a major finding. There is no round cap; the loop
   stops instead when it is not converging or when a finding is really a question for the owner.
4. **Merge locally.** A green Lesson is squash-merged into `main` on the machine, one at a time,
   with `test-all` before and after; a suite the merge turned red reverts it at once. The nightly
   backup pushes later, if a remote is set up. No hosted service is needed.
5. **The path gate.** Before every merge, `state/hooks/self-improve-apply.mjs` refuses a diff that
   touches the guarded set (the gate section, the registers, the gate guard and its wiring, and
   the path gate itself), leaves the repo, or adds a secret shape. It fails closed.

Everything for the owner waits in the digest for the morning brief. A shipped Lesson is recorded in
a tracked ledger, so a recurrence counts as a Repeat lesson and the weekly line shows whether the
learning sticks.

## Consequences

- Nova improves overnight without the owner's hands, within a reach the path gate makes mechanical.
- A bad fix can land; the after-merge `test-all` and the revert-on-red rule bound the damage, and a
  reverted Lesson waits for the owner to say what should change.
- Night builds draw on the Claude subscription, inside the house; the five-a-night ceiling and the
  Off-hours cut-off bound them.
