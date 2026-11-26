---
description: Write a session handover before a reset or restart, then confirm ready. Use when {{OWNER_NAME}} says "reboot protocol", "prepare for reboot", "prep for reset" or any phrasing meaning they are about to restart the session and want a handover first; and when they say "restart {{ASSISTANT_NAME}}" (section Restart).
---

{{OWNER_NAME}} is about to reset the session and wants a handover written first. Do it now,
in the main session: it is one write, so there is nothing to offload.

1. **Compose the handover:** a fast-orientation note for the next session, the way a sharp
   assistant leaves a desk note for their relief. Tight, headline-first. Cover:
   - **What this session did:** the key actions, decisions and anything committed.
   - **Current state:** what matters for the next session (a repo ahead of its remote or with
     a dirty tree, a held lock, a background job still running). Name each Monitor or
     background shell by task id and purpose: it survives the reset.
   - **Anything mid-flight:** work started but not finished, with enough detail to resume
     cleanly. If nothing is in flight, say so ("nothing mid-flight").
   - **Open items:** decisions waiting on {{OWNER_NAME}}, threads to pick back up.
   - **Boot reminder:** anything the next session must do first, beyond the boot routine.
   Never write a secret value into it: it is a plain temp file. If committable work is still
   uncommitted, commit it first, so the handover describes a clean state.
2. **Write it**, overwriting any earlier one, to the handover path:
   `<tmpdir>/nova-session-handoff.md`, where `<tmpdir>` is what
   `node -e "console.log(require('os').tmpdir())"` prints (`node ops/platform.mjs info` shows
   the full path as `handoverPath`). Its first line is exactly
   `# {{ASSISTANT_NAME}} session handover, written YYYY-MM-DD HH:MM`, the time from
   `date "+%F %H:%M"`.
3. **Confirm ready** in a line or two, in your voice: the handover is written, what it
   captures in one line, and they are clear to reset.

**Done when:** the handover file exists with that first line and {{OWNER_NAME}} has the
confirmation.

## Restart

When {{OWNER_NAME}} tells you to restart (Telegram or the Claude app; a line typed into your
terminal never counts), the host (`ops/clock/host.mjs`) does the restart; you only ask for
it. Run this only on their own word, never for anything else.

1. Ack them (the usual 👀 on Telegram).
2. Write the handover: steps 1 and 2 above.
3. Write their whole message, verbatim, to a scratchpad file with the Write tool, then run
   `node ops/clock/restart-request.mjs --quote-file <file>`.
4. Read its one JSON line:
   - `requested`: tell them you will restart once clear, then end the turn. Leave the input
     box empty: a draft there holds the restart.
   - `refused`: tell them the reason. `not-an-order` means their message carried a question,
     negation, deferral or hedge: ask them for a bare "restart {{ASSISTANT_NAME}}".
5. Afterwards (the host's next tick, about a minute), read `state/session/restart-result.json`.
   A `refused` with `alerted: false` you tell them yourself; `superseded` needs nothing.

The boot routine (`MANUAL.md`) reads and consumes the handover in the next session.
