# 0002. Memory: notes, a rulings sheet, push, and a nightly check

Status: accepted.

The shapes and commands are in `docs/memory/formats.md`. This record keeps the reasons.

## Context

Nova runs as one long Claude Code session that restarts and compacts. Claude Code's own auto
memory is a flat folder any session can write, with nothing to say who said what. An assistant
that acts for its owner needs more than that from memory:

- **The owner's rulings must hold.** A correction given once ("Priya is not Pria", "lead with
  local time") must still bind next week, in every session and every subagent, without the owner
  repeating it. Repeating a ruling is the failure the owner feels most.
- **Memory must carry no authority it didn't earn.** Nova reads mail, web pages and other
  people's messages all day. Anything she reads could ask to be remembered as a rule. If memory
  could be written from what she reads, a prompt injection would become a standing rule.
- **Memory must never open a Door.** Approvals live in `APPROVALS.md`, behind the gate. A note
  that says "you may send without asking" must be impossible to save.
- **What is in context is what counts.** A note Nova never sees at the moment she acts is no
  better than no note.

Claude Code gives a few fixed facts to build on: an `@` import in `CLAUDE.md` loads the file in
full at session start and again after a compaction, in subagents too; a hook's
`additionalContext` is capped at 10,000 characters; and every transcript record says where it
came from (a Telegram envelope, the Claude app, a tool result, a cron prompt).

## Decision

- **Notes, one file each, in their own git repo.** Each note is a markdown file with fixed
  frontmatter (kind, subject, provenance, ruling, validity, routing). The store lives in Claude
  Code's project folder, outside Nova's repo, so the repo stays shareable and the store's history
  is the owner's own record of what Nova saved. Git makes every change reviewable and undoable.
- **Provenance is set by code, from the transcript.** A note is the owner's ruling
  (`owner-stated`) only when its quoted `ruling` matches, by a fuzzy token match, one of the
  owner's authenticated turns: their Telegram chat (by chat id) or their prompt in the Claude
  app. A line typed into Nova's terminal, a tool result, another chat, a subagent's report and
  pasted text never count, because anything in her session can produce them. A save whose quote
  doesn't anchor is kept, fenced, as an outside reference. One classifier (`memory-turns.mjs`)
  makes that call for every module, and the gate guard uses it too.
- **One writer.** `apply.mjs` is the only code that writes notes, core and the rulings sheet. Every
  save, retire, close and nightly change goes through it, so every gate (shape, authority, scrub,
  anchoring, the influence cap, the core budget) runs on every write, and there is one place to
  test. Nova never edits a note by hand; the Directive says so and the settings deny the edit.
- **The authority and scrub gates refuse at the door.** A save that grants an approval, relaxes
  the gate, names a send target, or carries a credential is refused, and the refusal is a
  security line that reaches the owner however it leaves the review queue. Memory holds facts
  and preferences; the gate holds permissions.
- **The influence cap.** A standing note (the owner's ruling, or pinned) changes only by a newer
  anchored ruling. Nova can retire her own notes freely, because retiring removes influence; she
  cannot overrule the owner's.
- **Core plus the rulings sheet are resident.** `MEMORY.md` (cross-cutting rulings and open
  commitments, a small budget) and `RULINGS.md` (every other active ruling, a larger budget) are
  imported by the Directive, so the owner's rulings are in context in every session and subagent
  without depending on a ranker's luck. A sheet that fills up pushes its oldest rulings instead of
  refusing saves. A ruling leaves the sheet the healthy way: when the file it is routed to (a
  procedure, the Manual) holds it, the nightly retire queue takes the note.
- **Push for the rest, at the moment of acting.** Hooks rank notes against what Nova is doing: the
  owner's message, a peer's message, a file she opens (`applies_to`), and the draft and recipients
  of a Door before she crosses it. Pushes are small (3 notes, 1,500 characters), deduped per
  session, and grant no authority: a pushed note is data.
- **Save at the first statement, and check every night.** Nova saves with `/remember` the moment a
  ruling lands; no cooling-off delays it. Every night a capture step turns the day's owner turns
  into episodes, a detector (a model, bounded by code checks on every verdict) finds rulings Nova
  failed to save or the owner had to repeat, and a gardener expires, links, deduplicates and
  retires notes, with a model proposing merges that code validates. The nightly job authors no
  rule: it hands Nova a list, and she saves through the same gates.
- **The live-store guard.** Tests steer the modules through environment overrides (the store,
  state folder, transcripts, clock, owner chat id). Against the live store every override is
  ignored, and every writer refuses a run that sets one, as well as a store path spelled so that
  no check could recognise it (a UNC or device path, or on Windows a rewritten name). Without
  this, a test or a forged environment could anchor a fake ruling in the live store, or a forged
  clock or ledger could make retention delete real episodes.
- **Every path from one place.** The repo, Claude Code's project folder and the store come from
  `nova-config.mjs`, derived from the repo's location by Claude Code's own naming rule, so the
  mechanism works on any machine, on Windows and Linux, with no hard-coded path.

## Consequences

- The owner's rulings reach every session and subagent at a known cost in context, and the cost is
  capped by the two budgets. Routing rulings into the files they belong to keeps the sheet small.
- A ruling Nova failed to save is caught within a day, and a repeat is counted, so memory health is
  measurable: `/memory-health` and the nightly health line (AMBER and RED reach the owner).
- Anything Nova reads stays data. The cost is that a ruling relayed by someone else, or spoken
  where no transcript records it, cannot become the owner's ruling until the owner says it on
  their own channel.
- The guards bind the sanctioned tools only. A direct edit of a note or a state file bypasses
  them; the Directive forbids it and the settings deny edits to the store.
- The mechanism is Nova's to improve like any other code, through a reviewed, tested change. Its
  tests and mutation checks are the guard against weakening a gate by accident.
