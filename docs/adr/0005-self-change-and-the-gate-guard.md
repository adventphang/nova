# 5. Self-change and the gate guard

## Status

Accepted.

## Context

Nova is meant to grow: the owner asks in plain words and she builds the procedure, the job or the
hook herself; at night she fixes what went wrong. A design that locks parts of her against her own
edits needs an outside engineer to change them, and a starter kit has none. Yet a few files decide
whether the gate holds at all. If Nova could quietly widen a Standing approval, lift an Exclusion,
soften the gate section of her Directive, switch off the check that watches those things, or change
what that check trusts as the owner's word, every other safeguard would be one edit away from
meaningless.

## Decision

Nova may change every part of herself: the Directive outside the gate, the Manual, procedures,
skills, agents, crons, code, tests, settings and the memory mechanism. Four changes are **Doors**
and wait for the owner's yes in chat, like any other Door:

- the gate section of `CLAUDE.md` (between `<!-- gate:begin -->` and `<!-- gate:end -->`);
- `APPROVALS.md`, for a grant or a narrowing (retiring an entry is a pure deletion and needs none);
- `EXCLUSIONS.md`, for lifting an entry. Adding one needs none: a pure addition whose `Next id:`
  line changes only its number, upwards. An added line that cites an id the register already
  holds ("E3 is lifted") counts as a lift;
- the gate guard itself and what it trusts: `.claude/hooks/gate-guard.mjs`; its wiring in
  `.claude/settings.json` (with `.claude/settings.local.json`, which could override that wiring);
  the Night loop's path gate, `state/hooks/self-improve-apply.mjs`;
  `state/hooks/memory-turns.mjs`, which decides which transcript turn is the owner's;
  `state/hooks/nova-config.mjs`, which supplies the owner's chat id; the owner's chat id
  (`ownerTelegramChatId`) in `config/nova.json`; and re-pairing Telegram, a shell command that
  runs `ops/setup.mjs telegram` once an owner chat id is set (the first pairing, with none set,
  passes, so the bootstrap works). An owner who has lost their Telegram account edits the files by
  hand outside Claude.

The rule itself lives inside the gate section of the Directive, so changing the rule is guarded
too.

A light **PreToolUse hook**, the gate guard, checks it mechanically on every file-editing and
shell tool call. Each guarded change has a **gate code**: `G-` and the first 6 base32 characters
of `sha256(target path + "\n" + proposed content)`, where the proposed content is the whole file
as the call would leave it (for a shell call, the command), normalised only for line endings and
trailing whitespace. When it denies, the guard names the code. It allows the call only when:

1. the owner's latest authenticated turn in the session transcript is a bare yes, at most 15
   minutes old;
2. Nova's latest message to the owner before that yes, after the owner's previous turn, on a
   channel the yes could see, contains that exact code. A Telegram yes answers only her latest
   Telegram reply to their chat, since the app's text never reaches it. A Claude-app yes answers
   her latest app text or her latest Telegram reply, since the owner may read Telegram and answer
   in the app; and
3. the call now being made hashes to the same code.

So Nova shows the owner the exact change with its code, in a message of its own, waits for a bare
yes, and retries the same change. It denies every subagent call outright.

**Paths are compared canonically.** The guard resolves both the call's path and each guarded path
through the file system (the real path of the nearest existing part, then the missing rest), and
compares an existing file by its identity (device and inode) too. So a symlinked or junctioned
folder, a file link or a hard link reaches the same verdict as the plain name. On Windows a path in
a spelling Windows rewrites (an 8.3 short name the file system cannot expand, a `:` stream such as
`::$DATA`, a trailing dot or space, a UNC or device path) is refused outright, whatever it names,
and so is a shell write that names a file by a short name. The path gate applies the same rules to
the paths a branch changes.

The wiring check is exact, in the guard and in the Night loop's path gate alike: a PreToolUse
entry with matcher `^(Edit|Write|MultiEdit|Bash|PowerShell)$` holding a command hook whose command
is exactly `node "$CLAUDE_PROJECT_DIR/.claude/hooks/gate-guard.mjs"`, with a timeout of at least 10
seconds (a hook that times out fails open). Anything else (another command, an `echo` naming the
script, a short or missing timeout, a missing matcher) counts as unwired. `settings.json` must not
set `NOVA_OWNER_CHAT_ID` in its `env`, and must not set `disableAllHooks`.

`NOVA_OWNER_CHAT_ID` exists for tests and is honoured only in a test world: a run whose
`NOVA_STORE` or `NOVA_LAUNCHER_STATE` names a folder that is not, and does not hold or lie in, a
live memory store or state folder. The live session sets neither. `node ops/setup.mjs` writes
`config/nova.json` through a command that never names the file, so setting the chat id at
install is not blocked: setup is the owner's own act.

**Why a hook and not a lock.** The owner's yes already sits in the transcript as a turn only their
Telegram chat or their Claude app can produce, and the memory system's classifier already proves
which turns those are. So the guard needs no token, no state file Nova could forge and no terminal
step, and the owner approves a gate change exactly as they approve a message: by saying yes to what
they were shown. The code ties the yes to the very change shown: change one character and the code
changes, so an old yes, or a yes to another item, covers nothing. A lock would need a key holder
outside Nova, which a single-owner kit cannot assume.

## Known bypasses

These are accepted, not engineered away; the Directive binds Nova whether or not the hook fires.

- A script that writes a guarded file without naming it on the command line.
- Merging a branch that changes a guarded file. The Night loop's path gate refuses such a merge;
  the gate guard stays out of the way of ordinary git work.
- A user-level `disableAllHooks`, or any change outside the repo the hook cannot see, such as an
  environment variable set by the launcher.
- The hook fails open on input it cannot parse, so a change to the harness's hook payload would
  silence it; its tests pin the payload shape it reads.
- Another PreToolUse hook that returns `updatedInput` could swap the call's target after the gate
  guard allowed it. Doing so takes deliberate scripting (a hook written to rewrite tool input), and
  that hook is itself a change Nova makes in the open, which review and the Directive cover.
- `backupConfirmed` in `config/nova.json` is self-attested: Nova could set it herself, and the
  nightly backup would then push to a remote nobody checked. The real defence is the `gh`
  visibility check, which refuses a public remote whatever the config says, so the bootstrap
  recommends installing `gh` whenever a backup remote is set up.
- An addition to `EXCLUSIONS.md` that lifts an entry without citing its id ("all of the above are
  lifted"). The guard catches the cited form only.

## Consequences

- Nova changes herself freely, and the owner sees, in full and with its code, every change to the
  things that keep the gate honest.
- A shell write to a guarded file is coded by its command, since its effect cannot be judged; the
  Edit and Write tools, judged by content, are the usual route.
- A false positive (a command that only names a guarded file next to a write signal, or a Windows
  path that only looks rewritten) costs one denial and a re-phrased command or path.
- Retiring an approval and adding an exclusion, the two changes that only narrow what Nova may do,
  need no yes.
