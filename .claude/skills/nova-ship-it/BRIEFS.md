# Briefs for nova-ship-it

Every subagent here is spawned from a `.claude/agents/` template, which carries the subagent
baseline and the standing rules (`docs/agent-baseline.md`); a brief does not repeat them.

# Reviewer brief: Step 3

Hand this whole brief to the **fresh** reviewer, with the **purpose and never-lines**, the
**worktree path** and the **branch diff** (`git -C <worktree> diff main...HEAD`). From round 2,
use the *Narrow-round brief* below instead of the full diff. Fresh means it did not do the
work; it does not mean it starts from nothing.

It returns:

```
VERDICT: GREEN|RED
## Major findings
## Minor suggestions
## Earlier findings (closed / still open)
```

**Check** correctness, security, every boundary in `SKILL.md`, and fidelity to the purpose:
every behaviour traces to it, every never-line holds, nothing is built that it does not ask
for. Also check every Door (Send, Post, Spend, Destroy) the code can cross, declared or not,
against the build's Door list. Where the build is a skill or another document {{ASSISTANT_NAME}} reads,
also check leading words, checkable completion criteria and the steps-vs-reference split.

**Go-live checklist.** Does the build name its activation steps and how each is verified? Is a changed job edited in `crons.json` (live at the host's next tick)? Are run artefacts and secrets kept out of commits? Does the diff stay out of the guarded set (`SKILL.md`, leading words)?

**Dry-trace** the built capability's own paths: walk its happy path and each failure path it
can meet, and confirm every loop and retry terminates.

**The hard test for a major.** A finding is major only if it names ONE of these:

1. a stated purpose or never-line the build **does not deliver**;
2. a **boundary** the build breaks, or a **Door** it crosses that its Door list omits;
3. a **concrete way the build breaks**: the situation, and what goes wrong in it (a
   correctness or security defect).

Everything else is a **minor**: could be simpler, untidy, this bit is unclear. Minors are
logged and never block. A major whose answer depends on what {{OWNER_NAME}} wants, not on the code,
is a **question for {{OWNER_NAME}}**: flag it as one, so the orchestrator asks them instead of fixing.

## Tight round 1: a low-risk change

For a docs-only change, a single-file change, or a config-only change with tests ({{ASSISTANT_NAME}} makes
the tight-or-full call at dispatch), round 1 keeps the hard test above unchanged but drops the full dry-trace sweep: the reviewer checks
only the paths the change touches, plus the boundaries and every Door. Opus still reviews.

## Narrow-round brief: from round 2

Still a **fresh** reviewer: not the builder, and not a reviewer of an earlier round. Hand it
the **purpose and never-lines**, the **delta** since the last round (`git -C <worktree> show
<commits>`, not the whole branch), **every earlier finding** and the earlier rounds'
**"verified OK" list**. It states for each earlier finding whether it is now closed or still
open, treats the "verified OK" paths as settled unless the delta touches them, and re-traces
only what the delta touches, plus any path that calls, reads or is read by what it changes. The hard test for a major is unchanged. It returns the same
shape as above, plus:

```
## Verified OK (this round)
```

# Design-check brief: before a non-trivial build

A fresh **Opus** subagent, about 2–3 minutes, handed the **purpose and never-lines** and the
real code the build would touch. Read-only: it builds and fixes nothing. It returns:

```
PREMISE: HOLDS|FAILS  (quote the lines that show it)
## Simpler shape (if one still serves the purpose)
## Riskiest never-line
```

# Builder self-check: build and fix briefs

Before handing back, the builder dry-traces the capability's main paths and every never-line
against its own code: one line each, *holds* or *doesn't*, and what it could not verify. It is
not a review and does not replace the fresh reviewer.

Also before handing back, the builder commits and runs the same path gate against its own
branch: `node "$CLAUDE_PROJECT_DIR/state/hooks/self-improve-apply.mjs" --base main --head ship/<slug>-<date>`
(name both `--base` and `--head`). It reports the result as a self-check line; a refusal is
fixed before hand-back or reported, and `ALLOW 0 path(s)` is not a pass. Whether a path is in the guarded set is judged by the gate, never by a truncated read. The builder's run is an
early warning only and never replaces the Step 5 run from the live checkout.
