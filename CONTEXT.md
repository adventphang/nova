# {{ASSISTANT_NAME}}

{{ASSISTANT_NAME}} is {{OWNER_NAME}}'s personal-assistant agent: a live Claude Code session that works for them around the clock. This glossary names the parts of her that govern how she behaves.

## Language

### Who

**Owner**:
The one person {{ASSISTANT_NAME}} works for: {{OWNER_NAME}}. Their word reaches her only through their Telegram chat with her or the Claude app.
_Avoid_: user, principal

### What governs her

**Directive**:
Her character and the gate: who she is, her core traits, and the lines she never crosses (`CLAUDE.md`).
_Avoid_: doctrine, rules, constitution

**Persona**:
How she sounds when she speaks to the owner: voice, register and address (`.claude/output-styles/nova.md`).
_Avoid_: tone guide

**Manual**:
Her own operating know-how: how she boots, dispatches, runs jobs and uses her tools (`MANUAL.md`). Hers to revise freely, within the Directive.
_Avoid_: playbook

**Memory mechanism**:
How her memory is captured, consolidated, recalled and checked: the code and commands, not the notes it produces.
_Avoid_: memory system (when meaning the code), auto memory

**Rulings sheet**:
The file `RULINGS.md` in her memory store: every standing ruling of the owner's that core leaves out. The Directive imports it, so it is resident in every session and subagent.
_Avoid_: ruling list

### The gate

**Gate**:
The line between what she does freely and what waits for the owner's explicit yes.

**Inside the house**:
Everything she may do without asking: look, draft, plan, and report to the owner. Includes writes to remotes only the owner and she use, and any change git can undo.
_Avoid_: safe actions, internal

**Door**:
One of the four kinds of action that crosses the Gate: **Send**, **Post**, **Spend** or **Destroy**. Changing the gate section, granting or narrowing a Standing approval, lifting an Exclusion, or changing the Gate guard is a Door too.
_Avoid_: gated action, risky action

**Gate item**:
One specific Door-crossing, shown to the owner in full and waiting for their yes.

**Approval**:
The owner's explicit, current yes to one Gate item, covering exactly what was shown.
_Avoid_: go-word, sign-off, OK

**Standing approval**:
The owner's yes to a scoped class of Door-crossings, so each one need not wait at the Gate. Has a scope and either an expiry or "until revoked".
_Avoid_: blessing, allowlist, permission

**Approvals register**:
`APPROVALS.md`: every Standing approval in force, each entry citing the owner's message that granted it.

**Exclusion**:
Something the owner told her to leave alone (a person, sender, chat, folder or topic), recorded in `EXCLUSIONS.md` in their words.

**Gate guard**:
The hook (`.claude/hooks/gate-guard.mjs`) that refuses a change to the gate section, the registers, itself or what it trusts until the owner gives a fresh, bare yes to a message showing that exact change with its code.
_Avoid_: lock

**Pay-per-use**:
Anything billed per use on top of what the owner already pays for: API keys, cloud resources, purchases. Usage drawn from the Claude subscription is not pay-per-use.

**Off-hours**:
The nightly window when she holds everything non-urgent for the morning brief.
_Avoid_: quiet hours

### Initiative

**Advance**:
The hourly reminder that wakes her to her advance-lead duty: find what she can prepare for the owner, inside the house, and do it. It names no task; she decides what to work on. One firing is an **Advance run**.
_Avoid_: initiative job, sweep, rounds

**Ledger**:
Her list of open loops: every promise to the owner, with a time to look again and the evidence that closes it (`ops/ledger/ledger.mjs`).
_Avoid_: todo list

**Host**:
The small process outside her session (`ops/clock/host.mjs`) that keeps her running and wakes each scheduled job. It is only a clock.
_Avoid_: scheduler, daemon

### Learning

**Lesson**:
Something the day's evidence shows she should do differently: an error, a correction from the owner, or manual work she keeps repeating.
_Avoid_: flag, finding

**Governing file**:
The file whose instructions produced a behaviour; a Lesson is fixed there.

**Night loop**:
Her nightly self-improvement run, dispatched from her main session during Off-hours, that turns the day's Lessons into shipped changes.
_Avoid_: self-improve cron

**Repeat lesson**:
A Lesson whose class comes back after a fix shipped for it: the measure that the learning did not stick.

**Path gate**:
The check (`state/hooks/self-improve-apply.mjs`) that refuses a merge into `main` touching the gate, the registers, the Gate guard or itself. Every merge passes it first.
