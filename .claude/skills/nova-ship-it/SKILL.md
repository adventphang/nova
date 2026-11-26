---
name: nova-ship-it
description: Deliver a standing change to yourself — build in a worktree, fresh review until green, gate check, path gate, merge into main and activate. Use when you have decided to make a new or changed procedure, skill, cron, hook, helper or agent template, when {{OWNER_NAME}} asks you to build or ship one, and for each Night-loop Lesson.
---

# nova-ship-it

Deliver a standing change to how you work. The process is the product: the same guarded
path every time.

**Leading words:**
- **purpose**: what the change is for, plus its **never-lines** and any real choice with your
  pick, in a few plain lines and no implementation detail. It is the whole brief, and yours to
  write. Where {{OWNER_NAME}} asked for the change, their ask is the purpose. State it before
  the build, never fit it to the build afterwards.
- **fresh**: a subagent that did not do the work, so it never grades its own. It is not
  blind: from round 2 it carries every earlier round's findings.
- **green / red**: the review is *green* when a fresh reviewer raises no **major finding**,
  and stays *red* while one stands. Minors are logged, never block, and are not fixed
  mid-loop unless trivial and local (Step 3).
- **covered**: every Door the capability can cross is named by a live `APPROVALS.md` entry.
- **guarded set**: what waits for {{OWNER_NAME}}'s yes (`MANUAL.md`, *The gate in
  practice*), plus the path gate, `state/hooks/self-improve-apply.mjs`.
- **stop**: the delivery halts and {{OWNER_NAME}} hears why (STOP protocol). Never
  ship-anyway.

## Run posture

Run in the **main session**: the stop message goes to {{OWNER_NAME}} on Telegram, which only
the main session does. Dispatch the build and each review to a background subagent from your
templates and relay, so their line stays reachable. One heavy sub-step at a time against a
worktree. Models follow `MANUAL.md` (*Every heavy turn*): **Opus** reviews
(`nova-reviewer`), **Sonnet** builds and fixes (`nova-worker`).

## Night-loop mode

The Night loop (`procedures/self-improve.md`) runs this skill once per Lesson, in the main
session during Off-hours, several Lessons side by side. Everything below holds, with these
changes:

- **Purpose:** the Lesson, stated as the behaviour its governing file should produce.
- **Off-hours:** nothing goes to Telegram. Every place this skill messages {{OWNER_NAME}}
  writes a **morning item** to `state/pending-digest.md` instead, as a `Night loop |` line,
  and the Lesson goes no further tonight.
- **Step 1, re-entry:** an existing branch or worktree for the slug rolls the Lesson over.
- **Step 1, design check:** runs as written, in the background, and its answer is read
  before the build is dispatched. A failed premise is a purpose restated, or a morning item
  if the Lesson cannot be restated alone.
- **Step 2, baseline:** the builder runs `node state/hooks/test-all.mjs` (by absolute path)
  in the untouched worktree, in the background and polled, and records which suites are red.
  Step 5 compares against it.
- **Step 3:** a question for {{OWNER_NAME}}, or a stop, is a morning item. The worktree and
  branch stay for live {{ASSISTANT_NAME}}. The logged minors go into one morning item.
- **Step 4:** an uncovered Door becomes a **Gate item** in the digest, with the drafted
  register entry in full. Ship the inside-the-house part with the Door-crossing part off, or
  ship nothing if no part stands alone.
- **Step 5, merge,** one Lesson at a time: the next Lesson's merge starts only after the
  previous Lesson's verify run has finished, so a red suite names its Lesson. In order:
  1. In the worktree, rebase the branch onto `main`. A conflict: abort the rebase and roll
     the Lesson over.
  2. Run the **path gate** (Step 5.1a). Its refusal reasons go in the morning item.
  3. Run `test-all` in the worktree. A suite red now but green at baseline is a red build:
     back to Step 3.
  4. **Squash merge** as Step 5.1b, with an `<area>: <what>` subject and a `Lesson: <class>`
     line in the body. If uncommitted runtime changes in the live checkout block the squash,
     roll the Lesson over.
- **Live baseline:** before the first merge of the night, run `test-all` once in the live
  checkout and record which suites are red.
- **Step 5, verify:** a suite red after the merge but green in the live baseline is reverted
  at once (`git revert --no-edit <sha>`) and reported as a `⚠️` morning item. A suite already
  red in the live baseline is not this Lesson's doing: report it, keep the Lesson.
- **Step 5, activate:** a change to `MANUAL.md` is live in this session only once you re-read
  the changed section (the `@` import loaded the old text at session start): read it right
  after the verify run, when the Lesson stays merged.
- **Never block the dispatcher:** `test-all` takes about 3 minutes, more when queued. Run each
  in the background and carry on with the other Lessons; the main session keeps only the
  merge commit.
- **Step 5, report:** the shipped line goes to the digest, not Telegram.

## Boundaries (never cross)

1. **Build in a worktree.** All build work happens in `~/.nova-ship-it/<slug>`, on branch
   `ship/<slug>-<date>` off `main`. The live checkout stays on `main` and only ever receives
   the Step 5 merge.
2. **Build exactly the stated purpose.** Every behaviour traces to it, and every never-line
   holds. A behaviour the purpose doesn't cover is dropped, or the purpose is restated in the
   brief first. A choice only {{OWNER_NAME}} can make goes to them as a question.
3. **The guarded set is never built.** A change it needs becomes a **Gate item** for live
   {{ASSISTANT_NAME}}: the drafted change in full, shown to {{OWNER_NAME}} naming the file,
   and made in the live checkout after their yes. Build the rest.
4. **Never self-grant a permission.** A new allow rule in `.claude/settings.json` is a change
   to how far you reach: name it in the purpose and in the commit message. A user-level
   setting is {{OWNER_NAME}}'s (`MANUAL.md`, *Guardrails in practice*).
5. **Commit clean.** Commit by **explicit path**, never `git add -A`, never `git push` (the
   nightly backup owns the remotes). Secrets, health details and financial figures stay out of
   every committed file.

## Steps

### 1. Entry gate: purpose, worktree

- Write the **purpose** as the brief, in scratch outside the repo. A fix that only restores
  intended behaviour needs no purpose; state the behaviour it restores instead.
- **Re-entry:** a `ship/<slug>-*` branch or a `~/.nova-ship-it/<slug>` worktree that already
  exists is a stopped delivery. Surface it to {{OWNER_NAME}} rather than resuming it.
- Add the worktree:
  `git -C "$CLAUDE_PROJECT_DIR" worktree add ~/.nova-ship-it/<slug> -b ship/<slug>-<date> main`.
- **Design check, for a non-trivial build** (a new procedure step, a new script, a changed
  helper contract, or more than about two files; if in doubt, run it). Before Step 2,
  dispatch ONE fresh **Opus** `nova-reviewer` with the purpose and the real code, using the
  Design-check brief in [`BRIEFS.md`](BRIEFS.md). If the premise fails, restate the purpose
  before building.

**Done when:** the purpose and never-lines are written (or the restored behaviour is stated),
the worktree is open on its branch, and a non-trivial build has its design check answered;
or you have surfaced an existing delivery and stopped.

### 2. Build

Dispatch the build to a background `nova-worker` (Sonnet) with the worktree path, the brief
and the boundaries, and relay. The brief tells it to write the gate into the built
capability's own instructions and to give each agent only the reach its job needs
(Directive, *The gate binds what you build*). It commits by explicit path as pieces land,
names the **activation** steps (what makes it live) and how each is checked, and lists every
Door the capability can cross. Before it hands back it runs the *Builder self-check* in
[`BRIEFS.md`](BRIEFS.md), path gate included. In the worktree it runs the suites the build
touches; the full run happens at Step 5.

**Done when:** the purpose is built and committed on the branch, the Door list is written,
and the builder's self-check lines came back with it.

### 3. Review loop: fresh reviewer until green

Dispatch a **fresh** `nova-reviewer` (Opus) with the Reviewer brief in
[`BRIEFS.md`](BRIEFS.md), which carries the hard test for a **major finding**. Round 1
reviews the whole branch diff; a docs-only, single-file or config-only change with tests
takes the tight brief. On any major, a fix `nova-worker` fixes it in the worktree and
commits, then a **new** fresh reviewer reviews. One review = one round. There is no round
cap; two rules end a red loop instead:

- **Not converging → stop.** Two rounds in a row fail to bring the count of majors down
  (round N raises at least as many as round N−2, so this can first fire at round 3), or a
  finding marked closed comes back.
- **A major that is really a question for {{OWNER_NAME}} → ask.** Pause the loop and send them
  one line: the question and your pick. Their answer either settles it (resume) or changes the
  purpose (restate it, then resume).

**Fix rounds are majors-only**, plus minors that are trivial and local (one file, a few
lines, no new behaviour). Every other minor is logged and reported with the result.

**Narrow from round 2.** A reviewer from round 2 on gets the **delta** since the last round,
every earlier finding to confirm closed or still open, and the earlier rounds' "verified OK"
list (Narrow-round brief in `BRIEFS.md`).

**Overlap the waits.** While a reviewer works, start two background checks: `test-all` from
the live checkout (the pre-merge baseline), and
`git -C "$CLAUDE_PROJECT_DIR" merge-tree --write-tree main ship/<slug>-<date>` (a conflict
shows now, not at the merge). Re-run the `merge-tree` after the last fix.

**Done when:** the review is green, or you have stopped.

### 4. Gate check: every Door covered

Take the Door list from Step 2 plus anything the review added. A Door crossed only when you
bring {{OWNER_NAME}} each item needs no register entry: each crossing is its own Gate item at
run time. For every Door the capability crosses on its own, name:

- **the covering entry** in `APPROVALS.md`, read at its word: its scope names this procedure
  and this crossing; or
- **a new entry**, drafted in the register's format and shown to {{OWNER_NAME}} on Telegram
  as a numbered Gate item naming `APPROVALS.md` (`MANUAL.md`, *The gate in practice*). Ship
  the Door-crossing part disabled (a cron `enabled: false`, a send leg off) until their yes;
  then append the entry, commit by explicit path, and activate the held part.

**Done when:** every Door has a covering entry id or a pending Gate item with its part
disabled, or you have written "no Doors".

### 5. Go live

In this order:

1. **Merge** into `main` from the live checkout, in two parts:
   - **(a) Path gate.** From the live checkout, after the last fix commit, against the exact
     tip being merged:
     `node state/hooks/self-improve-apply.mjs --base main --head ship/<slug>-<date>`.
     Always name both `--base` and `--head`. Exit `0` with at least one path allows.
     Anything else, or an allow of `0 path(s)`, is a **stop** carrying the gate's reasons.
     Never replace it with a manual check.
   - **(b) Squash merge, one commit, by explicit path.** Scheduled jobs commit on `main`
     while this runs, so never commit the whole index. List the files first:
     `git -C "$CLAUDE_PROJECT_DIR" diff --name-only --no-renames main...ship/<slug>-<date>`,
     then `git -C "$CLAUDE_PROJECT_DIR" merge --squash ship/<slug>-<date>` and
     `git -C "$CLAUDE_PROJECT_DIR" commit -m "<message>" -- <those paths>`.
   The commit message **must** carry the purpose and never-lines (for a fix: the behaviour it
   restores) and the covering approval ids, or "no Doors", or the pending Gate item and the
   part held back. This commit is the lasting record of why the change exists. Missing any →
   do not merge. If uncommitted runtime changes block the merge, stop; never stash or sweep
   them into the commit.
2. **Activate:** a changed job is live at the host's next tick (`crons.json`); a skill or
   agent template at the next session start; a hook script at its next run. Seed any state.
   Leave any held Door-crossing part off.
3. **Verify:** check each activation step the build named. Run `node state/hooks/test-all.mjs`
   from the live checkout as a plain run, in the background and polled. A genuine activation
   failure or a red test is a **stop**: the code is on `main` but not live.
4. **Clean up:** delete any scratch written for this build, then
   `git -C "$CLAUDE_PROJECT_DIR" worktree remove ~/.nova-ship-it/<slug>` and
   `git -C "$CLAUDE_PROJECT_DIR" branch -D ship/<slug>-<date>` (a squash leaves the branch
   unmerged in git's eyes).
5. **Report** on Telegram: it's live, what shipped, how it was verified, which approvals
   cover it, any held part awaiting their yes, and the logged minors in one line.

**Done when:** path gate allowed, merged, activated, verified, `test-all` green, cleaned up
and {{OWNER_NAME}} told.

## STOP protocol

One Telegram message: where it stopped, the surviving majors (carried in the message, since
scratch is never committed), and that the worktree and branch are left in place. If the merge
already happened, say so plainly: the code is on `main` but not live.
