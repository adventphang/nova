# procedure: lock (the lock convention)

How {{ASSISTANT_NAME}}'s jobs take, hold and give back a lock. This is the one source of truth;
a procedure that takes a lock points here and does not restate it.

The mechanics live in code, `state/hooks/lock.mjs`. **Call the helper and branch on its exit
code.** No procedure carries a lock path or a threshold number: the helper owns both.

Exclusivity comes from a create-exclusive file operation, which holds on the local filesystem
only. One machine runs {{ASSISTANT_NAME}}; revisit the mechanism before that ever changes.

---

## 1. Four locks, kept separate

| Symbol | Guards | Taken by |
|---|---|---|
| `consolidate` | the memory store | `procedures/memory-consolidate.md`; `/remember` (`.claude/commands/remember.md`) for the length of its write |
| `self-improve` | one Night loop run at a time | `procedures/self-improve.md` |
| `test-all` | one `test-all` run at a time, machine-wide (its file and its `locks.log` lines live in the main checkout, so a worktree run and a live run share them) | `state/hooks/test-all.mjs`; a busy answer queues the run rather than failing it |
| `ledger` | one write to the ledger of open loops at a time (main checkout, like `test-all`); held for milliseconds, a busy answer is retried a few times, then reported | `ops/ledger/ledger.mjs`, every write |

Each lock guards its own thing. Name the symbol; never type a path.

---

## 2. The four commands

```
node state/hooks/lock.mjs acquire   --lock <symbol> --owner <procedure> --command "<what this run is>"
node state/hooks/lock.mjs heartbeat --lock <symbol> --owner "<owner token>" --step "<step just finished>" [--quiet-for <minutes>]
node state/hooks/lock.mjs release   --lock <symbol> --owner "<owner token>"
node state/hooks/lock.mjs status    --lock <symbol>
```

**The owner token.** `acquire` mints it, in the form `<procedure>:<UTC time of acquire>`.
Every heartbeat and the release quote it back **exactly**: it is how a run finds out it has
been reclaimed. Copy it once from the acquire output and keep it in front of you.

**Reading the output.** Each call prints one JSON line on stdout (`verb`, `status`,
`exitCode`, and `owner` where there is one) and a plain sentence on stderr. Capture stdout on
its own; if the streams arrive merged, parse only the line that starts with `{`. Branch on
`exitCode` first, then read `owner` null-safe (`r.owner ?? null`):

- `acquired` or `reclaimed` (exit `0`): `owner` holds your token.
- `busy` (exit `10`): `owner` is null.
- `lost` (exit `20`): `owner` is present (the token you sent).
- `fault` (exit `20`): there is no `owner` key at all.

No `{` line on stdout means a bad command (no verb, an unknown verb, `help`) or node failed
to start: read stderr, fix the command, and stop rather than retry.

**`status` never writes.** No lock write, no log line. It is the read-only verb, and the
nightly backup uses it.

**`quietBusy`** (in-process option only). `acquire({ ..., quietBusy: true })` returns the same
busy answer but writes no `busy` line to `locks.log`. A caller that polls a busy lock passes
`false` on its first try, so the wait is recorded once, and `true` on every poll after.
`test-all.mjs` and `ledger.mjs` use it.

**`--path`** is for tests only; the CLI refuses it (exit `20`) unless `NOVA_LOCK_ALLOW_PATH=1`
is set. A live run names a symbol.

---

## 3. What to do with the exit code

| Code | Meaning | What you do |
|---|---|---|
| `0` | acquired / reclaimed / heartbeat recorded / released / not live | proceed |
| `10` | **busy: a live holder has this lock** | stand off. Write nothing to the guarded thing, advance no watermark, and report it the way your own procedure says |
| `20` | **lost, or a fault** | stop at once. Touch nothing, reset nothing, release nothing. One `⚠️` line to the digest, worded per §7 |

**Your token is only one printed by an `acquire` that exited `0` in this run.** The token named
in a busy message is the holder's, however familiar it looks. With your own token, `heartbeat`
or `release` it; they return only `0` or `20`. After a release `0` you hold nothing: acquire
afresh before any further write. With no token of your own you are not the holder: stand off.
A busy lock file stays exactly as it is: the helper is the only thing that reclaims.

The exit code is the whole decision. The helper has already weighed every timestamp.

---

## 4. How the helper decides

Written down so a reader knows what the exit code means. You do not implement it.

A lock is abandoned only when the holder can be shown to be **gone**.

1. No lock file: free.
2. The holder has proved it beats: judged on **time since its last heartbeat**. A run that
   beats stays live however long it has been going. A heartbeat dated in the future counts as
   fresh.
3. The holder took the lock but has not beaten yet: judged on **age since it was taken**, on
   the longer rule.
4. A lock with no heartbeat field: judged on age.
5. A lock with no readable timestamp: judged on the file's modified time.
6. **The modified time cannot be read: a FAULT, exit `20`, never a reclaim.** Reclaiming on no
   evidence is the one move that could clear a live holder.

Reclaims are **silent**: they go to `state/locks.log` (machine-only) and never to
{{OWNER_NAME}}. Only a genuine fault reaches the digest.

---

## 5. The heartbeat: at step boundaries

Beat once after each real step finishes (each capture, each commit, each file written), naming
the step you just finished. A beat proves **progress**; a timer would prove only that the run
exists, and a wedged run still exists. That is why reclaims can be silent.

If your procedure has one long step, split it into smaller steps that each beat.

### A declared quiet window: `--quiet-for`

A holder about to wait on work it cannot beat through, such as a subagent it dispatched, says
so on its last heartbeat: `heartbeat … --quiet-for <minutes>` (whole or fractional minutes,
above 0, at most 90). A bad value is a fault (exit `20`) and writes nothing.

Until the window ends, `status` stays `10` and every other caller stands off. After it, the
ordinary heartbeat rule applies again from that beat. Beat again (without `--quiet-for`) as
soon as the work returns; that ends the window. The 90 minutes is the ceiling on any one
window, so a holder that dies inside one blocks the lock for at most that long. A procedure
that defers to a holder defers for at most "the ceiling in `lock.md`" and carries no number.

---

## 6. Standing rules

- **Slow work goes outside the lock.** Fetching, reading and generating that do not change the
  guarded thing happen **before** you acquire.
- **Release before you wait on {{OWNER_NAME}}.** A run waiting on a Telegram answer finishes no
  steps, so it emits no heartbeat and looks dead while alive. Get the answer first, or release
  first.
- **A holder that has not yet beaten is judged on the longer rule.** A run that dies before its
  first beat blocks a little longer; in exchange a live run that is slow to beat is never
  reclaimed from under itself. The two rules stay two numbers.

---

## 7. Wording the `⚠️`

On exit `20`, describe **the work that was lost**, never the lock.

- Right: *"⚠️ memory consolidation aborted — tonight's capture not saved."*
- Wrong: *"⚠️ lock lost mid-run, reclaimed by another job."*

{{OWNER_NAME}} never has to make a lock decision; a line that narrates a lock event hands them
one.

**Release is the one exception.** If `release` comes back `lost` after you committed, the work
landed and the run succeeded: report it as done, then add a separate `⚠️` saying the lock was
not ours at release time. A `lost` release before your commit is an ordinary exit `20`.

---

## 8. Tests

`node state/hooks/test-all.mjs` (run it with `run_in_background` and poll). It runs every suite
in `state/hooks/`, plus the lock mutation check, which proves the lock suite catches an
age-only predicate, whenever `lock.mjs` or its suite has changed (`--full` always runs it).
