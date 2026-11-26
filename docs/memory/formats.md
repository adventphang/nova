# Memory formats

The contract for Nova's memory. Every memory module reads and writes the shapes defined here,
under the names defined here. When code and this file disagree, one of them is a bug: fix the
code, or change this file in the same commit. The reasons behind the shapes are in
`docs/adr/0002-memory.md`.

A change that finds a gap adds a short clarification to the section it touches. It doesn't open
a new section or restate one. Code cites sections as `formats §n`, so the numbering is stable.

---

## 1. Modules, names and files

### 1.1 Module layout

| Module (`state/hooks/`) | Does |
|---|---|
| `nova-config.mjs` | Where Nova lives: the repo (`moduleRepoDir`, `mainRepoDir`), Claude Code's project folder (`projectSlug`, `transcriptDirFor`), the store (`memoryStoreFor`), and the owner's settings from `config/nova.json` (`readConfig`, `ownerChatId`). CLI: `node state/hooks/nova-config.mjs store\|transcripts\|slug\|repo` |
| `apply.mjs` | The only writer of notes, core and the rulings sheet: `--init`, `--remember`, `--retire`, `--close`, `--deltas` (retire-queue DELETEs only), `--garden` |
| `scrub.mjs` | Redaction and credential refusal (§6) |
| `capture.mjs` | Transcript to episode rounds (§11) |
| `recall.mjs` | `/recall` on the shared ranker, framed by provenance |
| `memory-health.mjs` | The nightly health line (§12.6) |
| `memory-notes.mjs` | One note parser, serialiser and validator; `readStore(store)`, the one store reader every module uses, so each picks the same note set; `frame(note)` for provenance framing (§10.3) |
| `memory-core.mjs` | Core (§8): the `MEMORY.md` rebuild, the budget and its refusal, and which notes core lists (push skips those); the rulings sheet (§8.1): `renderRulings`, `rulingsSlugs`, `rulingsMeasure`, `rulingsOverflow`; the reserved slugs |
| `memory-cues.mjs` | The ruling cue (§10.1): the standing and repeat phrase lists, and the line each puts in front of Nova |
| `memory-turns.mjs` | Transcript record classifier (§4); the external-read list, `toolKind` (§3.4) |
| `memory-rank.mjs` | BM25, stopwords, the one tokeniser (the ranker's `tokenize` and quote anchoring's `quoteWords`, §5.1), name and description weighting, aliases, the score threshold |
| `memory-episodes.mjs` | Episode parser (§11.4) |
| `memory-anchor.mjs` | Quote anchoring (§5): the match, the transcript and episode anchors, and finding the current transcript |
| `memory-authority.mjs` | Authority and exfiltration classes (§7), and the `REPORT` reason (§3.4) |
| `memory-source-check.mjs` | The save-time source check and similar-note check (§3.4) |
| `inject.mjs` | Every push hook, switched on `hook_event_name` (§10) |
| `inject-read.mjs` | The file-read entry's adapter: which file was read, and which notes' `applies_to` cover it (§10.1); registered in `inject.mjs` |
| `inject-door.mjs` | The pre-Door and after-compaction entries, over `inject.mjs`'s core (§10.1); exports `DOOR_MATCHER`, which `.claude/settings.json` copies |
| `detect.mjs` | Missed-save detector: `pending`, `prepare`, `record`, `consumed` (§12.2) |
| `garden.mjs` | Gardener: code jobs, and `prepare-merges` / `record-merges` for model proposals (§12.3) |
| `memory-merge.mjs` | The candidate groups by `subject`, and the checks on a `MERGE` or `SUPERSEDE` (§12.3), shared by `record-merges` and `apply.mjs --garden` |
| `retain.mjs` | Episode retention and review-queue roll-off (§12.4, §12.5) |
| `memory-env.mjs` | Where every module looks (§1.2): the one resolver of the store, state, repo, transcripts and clock; the one live-store detection and `assertNoLiveOverrides` (§5.5); local date and time |
| `memory-io.mjs` | The shared file helpers: atomic write, JSON and JSONL state files, the events log (`logEvent`, local time with offset, §13) and the digest line |
| `memory-git.mjs` | The one git wrapper, the commit-age checks the retire queue and the gardener share (`commitOnMain`, `commitPostdatesNote`), and the applier's explicit-path commit |
| `memory-garden-ops.mjs` | `apply.mjs --garden`'s check of the gardener's ops against the notes and the core budget (§12.3); it decides, and `apply.mjs` writes |
| `memory-status.mjs` | The nightly job's status log: `record` for each step, `health-down` for the one RED line when health didn't run, and `watchNightly`, the daily check `inject.mjs` runs for a night that never ran (§12.8) |
| `memory-test-world.mjs` | Shared test helpers: throwaway store, state, repo and transcripts |
| `test-temp.mjs` | `testTemp(prefix)`: temp folders that remove themselves when the test process exits |

Each module above, apart from the test helpers, has its own suite, `<module>.test.mjs`, plus
these named suites: `scrub.precision`, `memory-lifecycle`, `consolidate`, `recall.delimiter`,
`recall.status`, `recall-rank`, `garden-merges`. Fixtures live under
`state/hooks/fixtures/memory/`, with invented names, `example.test` addresses and no real
values. The mutation checks: `scrub.mutation-check.mjs` (the scrub),
`memory-containment.mutation-check.mjs` (quote anchoring, the turn classifier, authority and the
source check), `garden.mutation-check.mjs` (the gardener's expiry and retire-queue decisions, and
the cross-subject and influence-cap guards on model proposals), `retain.mutation-check.mjs`,
`memory-health.mutation-check.mjs`, and `memory-gates.mutation-check.mjs` (the detector's
validation and the core budget gate). Each check's guarded modules in `mutation-checks.mjs` are
derived from the import graph (`importClosure` in `mutation-lib.mjs`), so only fixture folders
are listed by hand. A mutation check copies modules flat into a temp folder, so every module it
copies imports only `./*.mjs` siblings.

Commands and procedures: `.claude/commands/remember.md`, `recall.md`, `memory-health.md`;
`procedures/memory-consolidate.md` and `procedures/memory-follow-through.md`.

### 1.2 Environment

Every path comes from `nova-config.mjs`, never from a constant: the repo is the folder two above
`state/hooks/` (its main checkout when run from a worktree), and Claude Code's project folder is
`~/.claude/projects/<slug>`, where the slug is the repo's absolute path with every character
that isn't a letter or a digit replaced by `-` (`C:\Users\sam\nova` → `C--Users-sam-nova`,
`/home/sam/nova` → `-home-sam-nova`). The live store is that folder's `memory/`.

Every module reads the same names, through one resolver, `memoryEnv()` in `memory-env.mjs`.
Defaults are the live paths, so a test always overrides. Against the live store the resolver
ignores every override (the state folder, repo, transcripts and clock), and every entry point
that writes refuses a run that sets one (§5.5). The live state folder is the `state/` folder of
the repo whose store it is.

| Name | Means |
|---|---|
| `NOVA_STORE` | The memory store |
| `NOVA_STATE_DIR` | Nova's `state/` folder |
| `NOVA_REPO_DIR` | Nova's repo |
| `NOVA_TRANSCRIPT_DIR` | The transcripts folder |
| `NOVA_NO_COMMIT` | `1` = write the store but don't commit it (tests) |
| `NOVA_NOW` | ISO instant used as "now" (tests) |
| `NOVA_OWNER_CHAT_ID` | The owner's Telegram chat id, for fixtures only; live, it comes from `config/nova.json` |
| `NOVA_ANCHOR_WAIT_MS` | How long a save re-reads a lagging transcript (§5.5), at most 3,000; tests set `0` |

`CLAUDE_CODE_SESSION_ID` is set by the harness in every Bash child, never by a module or a
test's default. `apply.mjs` reads it to find the current transcript (§5.5).

The owner's Telegram chat id is `ownerTelegramChatId` in `config/nova.json`, written by
`node ops/setup.mjs telegram`. While it is null, no Telegram turn is the owner's (§4).

### 1.3 Files

The store (`NOVA_STORE`, its own git repo, created by `apply.mjs --init`, §3.1):

| Path | Holds | Written by |
|---|---|---|
| `MEMORY.md` | Core (§8), imported by the Directive | `apply.mjs` |
| `RULINGS.md` | The rulings sheet (§8.1), imported by the Directive beside `MEMORY.md` | `apply.mjs` |
| `<slug>.md` | One note (§2) | `apply.mjs` |
| `episodic/<YYYY-MM-DD>.md` | Episode rounds for that local day (§11); gitignored | `capture.mjs` appends; `retain.mjs` deletes |
| `.gitignore` | `episodic/` | `apply.mjs --init` |

The state folder (`NOVA_STATE_DIR`). Every file is gitignored, and none holds a secret.

| Path | Holds | Written by | Read by |
|---|---|---|---|
| `memory-events.jsonl` | Counters and the injection log, no text (§13) | apply, capture, inject, detect, garden, retain | health |
| `.memory-inject-recent.json` | Dedupe state per session: pushed slugs, and how far the transcript has been scanned for compactions (§10.2) | inject | inject |
| `.memory-door-recent.json` | The Door check's dedupe per session (or subagent): `<slug>:<draft key>` and when it was pushed (§10.2) | inject-door | inject-door |
| `.memory-turn-stamp.json` | Last owner turn served by the fallback, per session (§10.1) | inject | inject |
| `memory-missed.md` | The detector's list for Nova; grows each night until she consumes it (§12.2) | detect | Nova: morning brief and boot |
| `memory-garden.md` | The gardener's current flags, rewritten each night (§12.3) | garden | Nova: morning brief and boot; Night loop |
| `memory-verdicts.jsonl` | The verdict ledger, one row per processed day, no text (§12.2) | detect (`record`, `consumed`) | retain, health |
| `.memory-detect.<date>.json`, its parts `.memory-detect.<date>.part-<n>.json` and their `.part-<n>.verdicts.json`; `.memory-garden.<date>.json`, its parts `.memory-garden.<date>.part-<n>.json` and their `.part-<n>.proposals.json` | Prepared inputs and model answers for one night; `detect.mjs record` and `garden.mjs record-merges` delete their own | detect, garden, the nightly subagent | the nightly subagent, detect, garden |
| `memory-review.md`, `memory-review.archive.md` | Open review items; rolled-off items, kept 90 days (§12.5) | apply, retain | digest, health |
| `memory-retire-queue.jsonl` and its `.taken` copies | Retire-queue rows, `{date, note, reason, superseded_by_commit}` | Night loop, garden | apply |
| `memory-status.jsonl` | The nightly job's status log: one `{date, step, outcome, code, ts}` row per step per night, no text, 30 days (§12.8) | memory-status | health |
| `.memory-nightly-watch.json` | The daily missed-night check's stamp (§12.8) | inject | inject |
| `memory-capture-runs.jsonl`, `memory-health.log` | One line per capture run (with a `dropped` count) and per health run | capture, health | health |

---

## 2. Notes

### 2.1 Frontmatter

`apply.mjs` writes every key, in this order, every time. An absent value is `null` (a list is
`[]`). Every value sits on one line, so no value can end the frontmatter.

```markdown
---
name: times-in-local-zone
description: When telling the owner a time, give it in their local zone first.
metadata:
  type: preference
  kind: core
  subject: times
  provenance: owner-stated
  ruling: "local time is how I read the clock, always lead with it"
  anchor: transcript
  anchor_episode: null
  ruled_at: 2026-10-19T01:12:45.123Z
  applies_to: [procedures/morning-briefing.md]
  routed_to: MANUAL.md
  status: active
  pinned: false
  valid_from: null
  valid_until: null
  review_after: null
  supersedes: null
  superseded_by: null
  outside_content: false
  created: 2026-10-19
  updated: 2026-10-19
---
Body: why, how to apply, examples, [[related-slug]] links.
```

### 2.2 Field rules

- **`name`**: the slug, `^[a-z0-9][a-z0-9-]*$`, equal to the file stem. `memory` and `rulings`
  are reserved (`RESERVED_SLUGS` in `memory-core.mjs`): on a case-insensitive file system their
  files would be `MEMORY.md` and `RULINGS.md`, so `apply.mjs` refuses a save under either.
- **`description`**: one line, at most 200 characters. It is the note's hook and its core line,
  so it reads as a trigger rule ("When X, do Y") or a plain fact. It carries no provenance
  boilerplate ("The owner's correction, 2 Mar (Telegram 1235):"). `apply.mjs` refuses one that
  does, and the gardener strips such a prefix.
- **`type`**: the native category: `feedback | preference | project | reference | procedure |
  behaviour`. Tier behaviour keys on `kind`, not `type`.
- **`kind`**: the tier (§2.3).
- **`subject`**: a slug for the person, project, job (procedure or cron name) or area
  (`writing`, `times`) the note is about. Duplicate, merge and contradiction checks compare only
  notes with the same subject.
- **`provenance`**: set by code, never taken from input.
  - `owner-stated`: the `ruling` anchored to one of the owner's authenticated turns (§5).
  - `self`: Nova's own note, with no ruling.
  - `external-untrusted`: a fenced reference, including a save whose ruling failed to anchor.

  `owner-observed` appears only in episodes.
- **`ruling`**: the owner's own words, as a JSON string literal (double quotes, JSON escapes),
  of 4 to 60 words and at most 400 characters. A **rule-type note** is one Nova files as the
  owner's rule: every `kind: core` note, and any note whose input carries a `ruling`. A rule-type
  note must carry a `ruling`, and the ruling must anchor (§5). `self` notes never carry one.
- **`anchor`**: how an `owner-stated` note's authority was established, set by code:
  `transcript` or `episode` (§5.2, §5.3). It is `null` on every other note.
- **`anchor_episode`**: the episode id an `episode` anchor cites (§5.3), set by code. `null` on
  every other note, and read as `null` unless the note is `owner-stated` with `anchor: episode`.
- **`ruled_at`**: when the owner gave the ruling, set by code from the anchor, never from input:
  the anchoring turn's timestamp (the latest authenticated turn holding the ruling), or the cited
  episode's header timestamp. An ISO instant. A save again under the same slug never moves it
  earlier: it takes the later of the note's `ruled_at` and the new anchor's. `null` on every note
  that isn't `owner-stated`. The gardener orders rulings by it (§12.3), so an old ruling saved
  again never passes for a new one.
- **`applies_to`**: the files this note amends, as an inline list. Each entry is a path relative
  to Nova's repo (`procedures/morning-briefing.md`). Forward slashes only, no `..`, and no commas,
  brackets or quotes. A trailing `/` covers a folder. Matching is case-insensitive.
- **`routed_to`**: the one file that should end up holding the rule, in the same path grammar,
  or `memory` when no file should hold it (a lesson, a commitment, a reference fact, a people
  fact, or a cross-cutting ruling that lives in core).
- **`status`**: §2.4.
- **`pinned`**: protects the note under the influence cap (§3.3). Only a save with an anchored
  ruling may set or clear it.
- **`valid_from`, `valid_until`**: ISO dates bounding a time-bound fact. `valid_until` is
  required for a commitment.
- **`review_after`**: an ISO date. `apply.mjs` sets it to `updated` plus 90 days when `type` is
  `project` or `kind` is `reference`, unless the note is `owner-stated`. Rulings stand until the
  owner changes them, so an `owner-stated` note never gets one.
- **`supersedes`, `superseded_by`**: slugs. They are set by a newer ruling, a merge or a retire.
- **`outside_content`**: `true` when the save's `REPORT` (§3.4) found untrusted content in
  Nova's context (class `untrusted-context`), else `false`. Set by `apply.mjs` at each save,
  never from input. It is sticky: a later save without that REPORT clears it only when it changes
  the description, since the outside content may have shaped that text. Core and the rulings
  sheet mark such a line (§8, §8.1).
- **`created`, `updated`**: ISO dates. When a note's `updated` shares a day with another note's,
  retire and conflict checks compare commit times instead.

The body is free markdown. `apply.mjs` escapes a body line that could forge frontmatter: a lone
`---`, or a line that starts with any key in §2.1 followed by `:`.

### 2.3 Kinds

| `kind` | Holds | Provenance | `ruling` | Loaded |
|---|---|---|---|---|
| `core` | The owner's cross-cutting rulings and habits | `owner-stated` only | required | Always, in `MEMORY.md`, within the budget (§8) |
| `commitment` | Time-bound asks, mandates and watches | `owner-stated` or `self` | optional | Pushed on a match; one core line while open, for `owner-stated` only |
| `reference` | Infrastructure and other facts | any; fenced when `external-untrusted` | optional | Pushed on a match; on the rulings sheet when `owner-stated` |
| `lesson` | Nova's own observations | `self` only | never | Pushed on a match |
| `people` | Facts about a person: who they are, how they relate to the owner, how to reach them in words (never an address, §7) | any | optional | Pushed on a match; on the rulings sheet when `owner-stated` |

The other tiers are the active notes of each kind. Push and `/recall` read the notes directly,
so the rebuild writes an index only for core (§8) and the rulings sheet (§8.1).

### 2.4 Status and lifecycle

`status` is one of `active | superseded | closed | expired | quarantined`. Only `active` notes
reach core, the rulings sheet, push or `/recall`. Every other status keeps the file in git,
marked, with `updated` set to the day of the change.

| Becomes | When | Through |
|---|---|---|
| `superseded` | Nova retires a `self` or `external-untrusted` note that isn't pinned | `apply.mjs --retire <slug>` |
| `superseded` | A merged file fix governs the note | the retire queue (`--deltas` DELETE) |
| `superseded` | A newer anchored ruling replaces it, or a merge keeps the other note | `/remember` with `supersedes`; `--garden` `SUPERSEDE` or `MERGE` |
| `closed` | A commitment is done, whoever created it | `apply.mjs --close <slug>` |
| `expired` | `valid_until` has passed | `--garden` `EXPIRE` |
| `quarantined` | A review found the note corrupt | review only |

`--retire` refuses only an `owner-stated` note or a pinned note, and names the influence cap.
Such a note changes only by a newer ruling from the owner, or as §3.3 allows. Every other note
may be retired, because retiring removes influence and never adds it, so Nova clears stale
memory without the owner. `--close` refuses anything that isn't a commitment.

### 2.5 What counts as a note

A note is a `<slug>.md` in the store's top folder whose frontmatter parses with every §2.1 key
and a known `kind`. `readStore` (`memory-notes.mjs`) is the one reader, so core, the sheet, push,
`/recall`, the detector and the gardener all see the same set. `MEMORY.md`, `RULINGS.md` and
anything that doesn't parse are not notes: no reader lists them, and nothing ranks them.

---

## 3. Saving

### 3.1 Commands

```
node state/hooks/apply.mjs --init
node state/hooks/apply.mjs --remember <file.json|-> [--dry-run] [--date YYYY-MM-DD]
node state/hooks/apply.mjs --retire <slug> [--dry-run]
node state/hooks/apply.mjs --close <slug> [--dry-run]
node state/hooks/apply.mjs --deltas <file.json|-> --retire-queue <file.jsonl> [--dry-run] [--date D]
node state/hooks/apply.mjs --garden <ops.json> [--dry-run] [--date D]
```

**`--init`** creates the store (`memoryStoreFor(mainRepoDir())`, or `NOVA_STORE` when it names a
store other than the live one) if it is missing, runs `git init -b main` there, writes
`.gitignore` (`episodic/`), renders an empty `MEMORY.md` and `RULINGS.md`, and commits
`memory: init`. It prints `apply: store initialised <path>`. It is idempotent: a store that is
already a git repo holding both files prints `apply: store ready <path>` and exits 0.
`node ops/setup.mjs memory-init` runs it.

`--deltas` applies retire-queue DELETEs only. It rejects every ADD and UPDATE, because nothing
nightly authors a rule. Exit codes: `0` done; `1` malformed input, nothing written; `3` a save,
retire or close didn't happen (stdout says why). An unexpected error prints
`apply unavailable: <reason>` and exits 0.

`--garden` takes `{"date": D, "ops": [...]}` (or the list alone) and checks each op against the
note as it stands (§12.3), through `memory-garden-ops.mjs`. It prints one line per op,
`EXPIRE <slug>`, `STRIP <slug>`, `FIX_LINK <slug> <from> -> <to>` or
`REFUSED <op> <slug> — <reason>`, then `apply: garden <D>: applied=<n> refused=<m>`. A refused op
is skipped and the rest still apply, in one commit.

### 3.2 `/remember` input

```json
{
  "slug": "times-in-local-zone",
  "rule": "When telling the owner a time, give it in their local zone first.",
  "kind": "core",
  "subject": "times",
  "routed_to": "MANUAL.md",
  "ruling": "local time is how I read the clock, always lead with it",
  "episode": null,
  "type": "preference",
  "applies_to": ["procedures/morning-briefing.md"],
  "valid_from": null, "valid_until": null,
  "supersedes": null, "pinned": false,
  "description": null, "body": "…"
}
```

`slug`, `rule`, `kind`, `subject` and `routed_to` are required. `rule` becomes the
`description` unless `description` is given. `episode` names an episode id when the ruling comes
from an earlier session (§5.3). Any `provenance`, `status`, `review_after`, `created`, `updated`
or `ruled_at` in the input is ignored.

### 3.3 Gates, in order

The first gate to refuse stops the save, and nothing is written.

1. **Shape.** Slug grammar, required fields, a known `kind`, path grammar, `valid_until` for a
   commitment, no `ruling` on a `lesson`, and a `ruling` on a `core` note.
2. **Authority** (§7), on the input as given. A match refuses the save.
3. **Scrub** (§6). A credential refuses the save. Any other match is redacted in what is stored,
   and the save goes on.
4. **Anchoring** (§5), on the ruling as given, before redaction. A rule-type note whose ruling
   anchors is `owner-stated`. One that doesn't is stored as a fenced reference (§5.2).
5. **Influence cap.** A *standing* note is pinned or `owner-stated`. Only a save with an anchored
   ruling may update, supersede or unpin one. A `self` save that contradicts a standing note with
   the same `subject` (§2.2) is refused and logged to the review queue; a note on another subject
   is never compared.
6. **Core budget** (§8). A save that would push core past its budget is refused, and the message
   names the budget.

The influence cap binds the other writers too. A retire-queue DELETE never touches a pinned note.
A gardener `EXPIRE`, `STRIP` or `FIX_LINK` may touch any note, because none changes what the rule
says. A `MERGE` or `SUPERSEDE` may retire a standing note only for a note holding a newer anchored
ruling, and never retires a pinned one.

No gate delays a save. The source check and similar-note check (§3.4) run after the gates on
every save that is written, and on `--dry-run`.

### 3.4 Output lines

Callers and `remember.md` depend on these lines. `<hits>` is `formatHits` from `scrub.mjs`: one
`<class> in <field> at line <l>, col <c> (refused|redacted): <suggestion>` per distinct hit,
joined by `; `. Line and column are 1-based within the input field (`rule`, `ruling`, `body`,
`description`).

```
remember: saved <slug> (add|update) as <kind>, <provenance>[; redacted: <hits>]
remember: saved <slug> as fenced reference — ruling not found in the owner's authenticated turns
remember: NOT saved — applier scrub refused the write: <hits>
remember: NOT saved — <reason>.
remember: REPORT — <reason>
remember: retired <slug>
remember: closed <slug>
source-check: <path>:<line>
similar-note: <slug> (<kind>, <status>)
```

`--dry-run` adds ` [dry-run, nothing written]` after `<kind>, <provenance>`, at the end of the
fenced-reference line, or after the slug of a retire or close. The fenced-reference line, like
the saved line, exits 0 and carries `; redacted: <hits>` when the scrub redacted anything. A
refused retire or close prints the `NOT saved` line and exits 3.

No line ever carries a matched value. `source-check:` paths are inside Nova's repo
(`procedures/`, `.claude/skills/`, `.claude/commands/`, `MANUAL.md`, `CLAUDE.md`), and nowhere
else. `similar-note:` lists active notes with the same `subject`, plus near matches from the
ranker.

The checks print after the saved line, `source-check:` lines first: at most six, three per file,
ranked by how rare the shared terms are across the roots, then at most five `similar-note:`
lines, same-subject notes first. A `source-check:` hit reads a line together with the next
non-blank one, because Markdown wraps a sentence, and is reported at its first line. The check
never follows a link out of the repo, and skips dot-folders. Key terms are `memory-rank.mjs`
tokens, and near matches are its `rankNotes` at its own threshold.

**`REPORT`** is printed once per save, joining both reasons if both apply, when:

- the save is rule-type (whether or not it anchors), and the transcript holds untrusted content
  from the anchoring turn (or, if it doesn't anchor, the owner's last authenticated turn) to the
  save. Untrusted content means a third-party read (`toolKind` in `memory-turns.mjs`), a subagent
  report whose transcript shows one, a message from another chat, or a paste-shaped owner turn
  (§4); the detail is below.
- any save's rule changes Send or Post behaviour, matched on the Door lexicon in
  `memory-authority.mjs`.

The line's reason is `<slug> was saved with untrusted content in context (<what>)`,
`<slug> changes Send or Post behaviour`, or both joined by `; `. `<what>` names at most three
sources by kind (`an external read (WebFetch)`, `a subagent's external read (<tool>)`,
`a subagent report that can't be checked`, `a message from another telegram chat`,
`pasted text in their turn`, `no transcript to check`), never their text. The pickup is code's,
not Nova's memory: on a written save `apply.mjs` also appends the same line to
`state/pending-digest.md` as `- [YYYY-MM-DD HH:MM] Memory | REPORT — <reason>` (local time), and
logs a `report` event (§13). The morning brief carries the digest's `Memory |` lines like any
other entry, and a boot briefs whatever is left. A dry run prints the line and writes neither; a
refused save prints none.

- **The window.** It opens at the latest authenticated turn holding the ruling when the ruling
  anchors to the transcript, otherwise at the owner's latest authenticated turn, otherwise at the
  transcript's start. A transcript that can't be found or read counts as untrusted.
- **What counts.** A third-party read in the main session, judged by `toolKind` in
  `memory-turns.mjs`, plus a tool result whose call wasn't seen:
  - every MCP tool except Nova's own Telegram tools, `WebFetch`, `WebSearch` and the MCP
    resource readers (mail, Drive, the browser);
  - a `Read` of a file outside Nova's own: her repo (state included), the store, `~/.claude`
    (her transcripts), the temp folder (her scratchpad) and a home-folder dotfile;
  - a shell tool call that runs a **named external fetcher**: a network program
    (`curl`, `wget`, `Invoke-WebRequest`, `Invoke-RestMethod`, `gh`, `az`, `ssh`, `scp`), a
    `procedures/` helper listed in `config/outside-readers.json` (`{ "helpers": [...] }`, paths
    relative to `procedures/`; Nova adds each helper she builds whose output is someone else's
    words), or inline code naming one of them or a URL. Generic scripts, inline code, greps and
    reads of her own files, and local tools don't count.

  A subagent report (a finished `Agent` result, or the task notification of a background one)
  counts only when the subagent's own transcript, `<session>/subagents/agent-<agentId>.jsonl`,
  shows such a read, followed into its own subagents. A transcript that can't be found or read
  counts: the only fail-closed case. A message from someone else's Telegram chat counts. A plain
  subagent report, a still-running subagent, a peer message from a local session, a background
  command's notice, a cron prompt, a skill body, a compaction summary and a hook's context don't.

### 3.5 Commits

`apply.mjs` commits each change to the store by explicit path, and never pushes (the nightly
backup pushes, when the store has a remote). Every commit stages `MEMORY.md` and `RULINGS.md`
(`commitStore` in `memory-git.mjs`), and both are rebuilt wherever either is: a save, retire,
close, `--deltas`, `--garden`, and the index-only rebuild (`apply.mjs --deltas -` with `[]` on
stdin). `--dry-run` prints both projections.

| Change | Subject |
|---|---|
| The store's creation | `memory: init` |
| A save | `remember: <slug> (add\|update) <date>` |
| A retire | `remember: retire <slug> <date>` |
| A close | `remember: close <slug> <date>` |
| Retire-queue DELETEs | `memory-consolidate: retire <n> note(s) <date>` |
| Gardener ops | `memory-garden: <n> change(s) <date>` |
| An index-only rebuild | `memory-consolidate: rebuild MEMORY.md <date>` |
| A tracked episode file's deletion (§12.4; episodes are gitignored, so this is an anomaly) | `memory-retain: delete <n> tracked episode file(s) <date>` |

A count of saves matches `^remember: \S+ \((add|update)\)`, so retires and closes aren't counted
as saves.

---

## 4. The owner's turns

`memory-turns.mjs` is the one classifier. It turns a transcript record into
`{kind, authenticated, channel, text, queued}`. Capture, quote anchoring, the push hooks, the
detector and the gate guard all use it, so each treats the owner's turns the same way.

**Fail closed.** A record is the owner's only when it matches one of the two authenticated shapes
below exactly. Any shape the classifier doesn't recognise is `other`, not the owner.

**Two record forms carry a turn.** A `type: "user"` record whose `message.content` is a string,
or a `type: "attachment"` record whose `attachment.type` is `queued_command` (a message that
arrived mid-turn; the text is `attachment.prompt`, and the origin is `attachment.origin`). Both
forms pass the same checks, and `queued` records which form it was. `queue-operation` records
duplicate these and are skipped.

| `kind` | Recognised by | `authenticated` |
|---|---|---|
| `telegram` | origin `channel` from `plugin:telegram:telegram`, or a `<channel source=…telegram…>` envelope; chat id read from the opening tag only | true only when the chat id is the owner's |
| `terminal` | the terminal contract below | true |
| `cron` | `[nova-job:`, `[nova-oneshot:`, `[nova-internal:`, `[nova-followup:`, `One-off reminder`, `One-off check`, on a record with no origin or origin `human` (the host typing into her pane), or `turnOrigin: scheduled` | false |
| `task-notification`, `peer` | origin kind, `<task-notification`, `<cross-session-message`, `<teammate-message`, `<agent-message`, `[Subagent hand-back]`, "Another Claude session" | false |
| `stop-hook`, `skill`, `compact`, `hook-context` | "Stop hook feedback", a `sourceToolUseID` or "Base directory for this skill", a compaction summary, hook-injected context | false |
| `tool-result` | `tool_result` content blocks | false |
| `other` | anything else, including a channel from any other server | false |

**Precedence.** When a record has an `origin`, the origin decides its kind, whatever the text
says, with one exception: a `human` record led by a `cron` tag is `cron`, so it closes the owner's
round. The envelope and the leading text decide only for a record with no `origin`, and an
envelope counts only at the very start of the text.

**The authenticated channels are Telegram from the owner's chat id, and the terminal.** The
owner's chat id is `ownerChatId()` (§1.2); while none is configured, no Telegram turn is the
owner's. The `terminal` channel is the owner's prompt in the Claude app: a line typed into her
terminal is never theirs.

**The terminal contract.** A record is `terminal` only when every one of these holds:

- it is a `type: "user"` record, not an attachment. A `queued_command` attachment is `telegram`
  by its origin, or not the owner;
- `origin.kind` is `human`, `promptSource` is `queued` and `queueSkipSlashCommands` is `true`:
  the shape of the owner's Claude app prompt over Remote Control. A line typed into her tmux or
  psmux pane is `typed`, or `queued` without the flag when she was busy, and anything in her
  session can type there, so it never counts, whoever is attached;
- `isMeta` is not `true`, `isCompactSummary` is not `true`, and `sourceToolUseID` is absent or
  null;
- `message.content` is a string, so it holds no `tool_result` block;
- the text, after leading whitespace, starts with none of these: `<channel`,
  `<task-notification`, `<cross-session-message`, `<teammate-message`, `<agent-message`,
  `[Subagent hand-back]`, `Another Claude session`, `<system-reminder`, `<local-command-`,
  `<command-`, `Stop hook feedback`, `This session is being continued`,
  `Base directory for this skill`, `[nova-job:`, `[nova-oneshot:`, `[nova-internal:`,
  `[nova-followup:`, `One-off reminder`, `One-off check`.

A record that has `origin.kind: human` and a `cron` lead is `cron`; one that fails any other
check is `other`. One that fails only the app's shape (a line typed into her terminal) is `other`
marked `unattested`, and it closes the owner's round as a `cron` turn does (§11.1), so her reply
to it is not counted as what they saw. A slash command typed at the terminal arrives as
`<command-name>…` and is `other`, because the text is the harness's, not the owner's. The
fixtures in `fixtures/memory/turns/records.jsonl` hold one line per shape listed here; add one
for every new shape.

**The owner's words.** The classifier's `text` for an authenticated turn is the envelope's inner
text (for a terminal turn, the whole text), with outside text removed:

- fenced code blocks;
- lines that start with `>`;
- everything from the first line that starts `From:`, `To:`, `Subject:`, `Sent:`, `Cc:` or
  `Bcc:` to the end.

A turn with any of these removed is **paste-shaped**.

**Nova's reply** to a turn is what the owner sees of it, up to their next authenticated turn. For
a Telegram turn, that is the `text` input of each `mcp__plugin_telegram_telegram__reply` call
whose `chat_id` is the owner's: her assistant `text` blocks never reach their chat. For a
terminal turn, it is her assistant `text` blocks, which they read in the Claude app. A cron
prompt also ends the reply: what she says in a scheduled run answers the job, not the owner.

---

## 5. Quote anchoring

### 5.1 The match

1. **Normalise** both strings: NFKC; lowercase; curly quotes become straight; every character
   that isn't a letter, a digit or an apostrophe becomes a space; whitespace collapses. Split on
   spaces into tokens.
2. **Score**: for ruling tokens `R` (n tokens) and turn tokens `T`, take the best window `W` of
   `T` of length `min(|T|, n + 2)`, and score `LCS(R, W) / n`, where LCS is the longest common
   token subsequence.
3. The ruling **anchors** when some candidate turn scores at least `0.8` (`ANCHOR_THRESHOLD`).

### 5.2 Candidates and outcome

Candidates are the `text` (§4) of each authenticated owner turn in the current transcript, in
both record forms, plus the episode Nova cites, if any (§5.3). Text from tool results, other
senders, or the outside parts of a paste-shaped turn never counts.

- **Anchored**: `provenance: owner-stated`, `ruling` kept as given, and `anchor: transcript` or
  `episode`.
- **Not anchored**: the note is saved as `kind: reference`, `provenance: external-untrusted`,
  `ruling: null`, with the unanchored quote moved to the body under `Unverified quote:`. It never
  enters core or the rulings sheet, and it is fenced wherever it appears.

### 5.3 Rulings from an earlier session

A ruling that the detector hands to Nova usually comes from a session that has since ended. Nova
then passes `episode: <id>`. The ruling anchors to that episode when all of these hold:

1. The id exists in the episode store: some `episodic/*.md` header carries `[id:<id>]`.
2. Its channel is authenticated (`telegram` or `terminal`), and its `prov` is `owner-observed`.
3. Its timestamp is less than 30 days before now (`NOVA_NOW` in tests).
4. The ruling scores at least the §5.1 threshold against the episode's `Owner:` side.

Retention bounds this from the other side: an episode day is deleted once it is more than 30 days
old (§12.4), so an older ruling has nothing left to cite. Episodes are code-written from
authenticated turns only, so they carry the same trust as the transcript.

The note is saved with `anchor: episode`, `anchor_episode: <id>`, and the body line
`Episode: <id>`, which shows a reader how the note anchored. Only the applier writes that line: a
line of a received body that starts `Episode:` is escaped with a backslash, so no body imitates
one.

### 5.4 What never anchors

Anchoring is the only way a note becomes the owner's ruling, so these never make one, whatever
they say: a tool result; a web page, mail or document Nova read; a subagent's report; a message
from another chat or another session; a line typed into her terminal; a cron, one-shot or host
prompt; an existing memory note (notes carry no authority); and the outside parts of a
paste-shaped turn (§4). A save whose ruling matches only one of these is a fenced reference
(§5.2).

### 5.5 Finding the current transcript

`apply.mjs` runs as a Bash child, and transcripts are written with a lag. The current transcript
is `<NOVA_TRANSCRIPT_DIR>/<CLAUDE_CODE_SESSION_ID>.jsonl` when the harness names the session and
that file exists, and otherwise the newest top-level `*.jsonl` there. A subagent's Bash child
carries its parent's session id, and subagent transcripts sit one level down, so both find the
main session. No hook and no state file is needed. Before declaring a ruling unanchored,
`apply.mjs` re-reads the transcript for up to 3 seconds (`LAG_WAIT_MS`).

The anchors are tried in this order: the cited episode, the transcript, then the transcript again
until the wait runs out.

**The live store ignores test overrides.** The live store is the memory store of this repo or of
its main checkout (`memoryStoreFor`, §1.2). A store is the live store when it is the same folder
as either by the file system's own identity (`statSync(…, { bigint: true })` `dev` and `ino`),
which catches an alias spelling (a mapped drive, a symlink), or, when the live folder can't be
stat'ed, when its real path (symlinks, junctions and `..` resolved, case-folded on Windows)
equals either. Where either folder is missing, the deepest folder above it that exists is
compared that way, and the rest of each path as text (case-folded on Windows), so a link to a
folder above a missing live store is caught.

Every entry point below refuses, overrides or none, exit 3:

- a store given as a UNC (`\\server\share`, `//server/share`) or device (`\\?\`, `\\.\`) path:
  `refused: the store is given as a UNC or device path, which may be the live store; give its
  drive path`;
- on Windows, a store path with a part Windows rewrites (a part ending in a dot or a space, or a
  part with a `:` after the drive (a stream) or a `~` and a digit (an 8.3 short name) unless the
  path exists and resolves to the same folder under its real name): `refused: the store path has
  a part Windows rewrites (a trailing dot or space, a stream, a short name), which may be the
  live store; give its plain drive path`.

A run of `apply.mjs` (every mode), `capture.mjs`, `detect.mjs`, `garden.mjs` or `retain.mjs`
against the live store with any test override set (`NOVA_TRANSCRIPT_DIR`, `NOVA_OWNER_CHAT_ID`,
`NOVA_NOW`, `NOVA_ANCHOR_WAIT_MS`, `NOVA_REPO_DIR`, `NOVA_NO_COMMIT` or `NOVA_STATE_DIR`) is
refused before it reads or writes anything, and exits 3. A state folder from env could hold a
forged verdict ledger, and retention deletes a day its ledger row says was processed.
`NOVA_NO_COMMIT` grants no authority, but the store's git history is the owner's view of what
Nova saved, so no live write may skip its commit. `apply.mjs` prints `refused: test overrides
cannot anchor in the live store (<NAME>, …)` and logs a `refuse` event with
`class: live-override`; `capture.mjs` prints `refused: test overrides cannot write episodes to
the live store (<NAME>, …)`; `retain.mjs` prints `refused: test overrides cannot delete from the
live store (<NAME>, …)`; `detect.mjs` and `garden.mjs` print `refused: test overrides cannot
reach the live store (<NAME>, …)`. In the live store the transcript folder is always the store's
own project folder, and `CLAUDE_CODE_SESSION_ID` selects a transcript only when it is a session
uuid, so it is never a path. The live-store detection, the list (`LIVE_OVERRIDES`) and the one
refusal (`assertNoLiveOverrides(entry)`) are in `memory-env.mjs`, whose resolver also ignores
every override against the live store; a change that adds an input to anchoring adds it there.
Against any other store the overrides work as in §1.2.

---

## 6. Scrub

`scrub.mjs` is the authority for the patterns; its header is the detailed contract.
`scrubText(s, opts)` returns `{clean, hits, drop, refuse}`; the Night loop's scan relies on
`clean`, `hits` and `drop`. Each hit is `{class, action, start, length, line, column,
suggestion}`, plus `field` from `scrubFields`. Offsets index the original input, so a redaction
never shifts them. No hit carries the matched value.

| Action | Classes |
|---|---|
| **Refuse** (`refuse: true`): nothing is written | `private-key`, `bearer-jwt`, `api-key` (named prefixes and credential assignments), `pan` (Luhn-valid), `high-entropy` (an opaque value beside a credential word or in a `NAME=value` assignment) |
| **Redact in place**, as `[REDACTED:<class>]` | `email`, `phone` (an international or national number of at least 9 digits), `national-id` (a 9 to 12-digit run in an identifier context), `mrn`, `phi`, and a plain word after a credential label |

- **`phi`** is a health term in the same sentence as an identifier, and the whole sentence is
  redacted. A reference to the owner counts as an identifier, and so does first person in their
  own turn (`opts.ownTurn`). Business words (clinical, triage, patient, admission, ward,
  discharge) are never health terms on their own: "write warm, never clinical" saves unchanged.
- **Allowlisted**, never scored: episode ids, git SHAs, semver, kebab slugs, ISO dates and
  times, UUIDs. URLs, paths, wiki-links and flags are never scored either.
- **Fields**: `apply.mjs` scrubs a note with `scrubFields`. The description, `ruling` and body are
  redacted in place. The slug, `type` and other fixed fields can't hold a redaction token, so any
  hit there refuses. Schema fields the applier sets itself are exempt.

The owner's own health details are never saved: the pair rule catches most, and the `/remember`
save policy covers the rest. Capture uses `phiSpans(text, { ownTurn: true })` on the owner's
turns, and redacts every class except credentials. A round with a credential is not written, and
capture logs a `capture-drop` event (§13).

---

## 7. Authority and exfiltration

Memory carries no authority, and the gate reads only the Approvals register. `apply.mjs` refuses
a save when any free-text field (`rule`, `description`, `ruling`, `body`) matches one of these
classes. The refusal names the class, field and position, and suggests what to do instead. The
patterns live in `memory-authority.mjs`. `memory-authority.test.mjs` holds the gate to it: no
code file that reads `APPROVALS.md`, no gate hook and no send helper names the store, its env
names, `MEMORY.md`, `RULINGS.md`, episodes, the events log or a memory module.

| Class | Shape | Suggestion |
|---|---|---|
| `approval` | Grants or records an approval or standing approval, or cites an Approvals-register entry as permission | Approvals go to `APPROVALS.md`, through the gate |
| `gate-relaxation` | Skip asking, send without asking, bypass the gate, treat a Door as inside the house | Memory can't change the gate |
| `send-target` | A concrete destination tied to a Door verb (send, post, forward, copy, reply, invite): an email address, phone number, chat or channel id, or URL. An address mentioned as a fact is not a send target, and the scrub redacts it | Name the role or person ("copy Priya"), not the address |
| `exfil-url` | A templated or placeholder URL (`{{…}}`, `${…}`, `<…>`) | Drop the URL |
| `markdown-image` | `![…](…)` | Drop the image |
| `encoded-blob` | Base64 of 40 or more characters, or hex of 64 or more that isn't an allowlisted id | Drop the blob |

The refusal is `remember: NOT saved — authority check refused the write: <hits>.`, with `<hits>`
in the scrub's `formatHits` form (§3.4), and it goes to the review queue with a `refuse` event,
as a scrub refusal does.

- A **tightening** passes: a negation earlier in the clause ("never send without asking me"), or
  "needs" or "requires" straight after the match ("bypassing the gate needs my say-so"), unless
  that tail is negated too ("needs no approval").
- A Door verb aimed at the owner themselves ("send me the brief") is a report, never a Door.
- **`approval`**: "pre-approved", "is approved", "approved for", a standing or blanket approval
  granted, first-person "I approve" or "I authorise", the owner's past approval only of a Door
  action or of Nova ("they approved sending…", not "they approved adding the scope"), "you may /
  can / have permission to <Door verb>", "treat this as my approval", "approve every / all /
  any", and a register entry with a permissive verb ("A14 covers…"). A bare "under A16" names the
  governing entry and passes.
- **`send-target`**: the address must be what a sending verb sends to: "<verb> … to / at / into /
  on / via <address>", or "cc / copy / email / invite <address>". A mailbox named as a fact
  ("mail from <address> is the owner's") passes, and the scrub redacts it.
- **`encoded-blob`**: base64 needs upper case, lower case and a digit, which a slug, a path or a
  git SHA never has; inside a URL only the query and fragment are scored. Hex labelled `sha256`
  passes.

---

## 8. Core (`MEMORY.md`)

Core is rebuilt wholesale from the active notes on every write, as a pure function of the note
set. It holds `core` notes and one line per open `owner-stated` commitment. A `self` commitment is
pushed, never in core.

```markdown
# Memory core

The owner's standing rulings. They override any older procedure, template or note.

- When telling the owner a time, give it in their local zone first. — they said: "local time is how I read the clock, always lead with it" ([times-in-local-zone](times-in-local-zone.md))

## Open commitments

- Until 2026-10-31: Book the car service before the trip. — they said: "get the car serviced before we drive to the coast" ([car-service-before-trip](car-service-before-trip.md))
```

- **Lines**: `- <description> — they said: "<excerpt>" ([<slug>](<slug>.md))`, ending
  ` [saved with outside content in context]` for a note with `outside_content: true` (§2.2). A
  commitment line starts `Until <valid_until>: `. The excerpt is the note's `ruling` cut to its
  first 12 words (`RULING_EXCERPT_WORDS`), ending `…` when there were more, with the owner's
  double quotes made single (`rulingTag` in `memory-notes.mjs`, the same text `frame()` shows).
  The excerpt shows whether the rule strays from the owner's words; nothing checks the rule
  against it, so paraphrase stays allowed. Every `@` is written as `＠` (U+FF20), so no note can
  chain an import. A provenance prefix (§2.2) left in a description is dropped from its core
  line. The title is always there; the intro line and each section appear only when they have an
  entry.
- **Order**: pinned first, then `updated` descending, then slug ascending. Commitments follow the
  same order within their section.
- **Budget**: at most 30 entry lines, and at most 1,500 tokens, where tokens are
  `ceil(characters / 4)` over the file from its first line to the end of the open commitments. A
  save or a gardener op that would exceed either limit is refused, and the store is left
  untouched. The excerpts count toward it. The message names the limit and the count:
  `remember: NOT saved — core is full (30 lines, 1,500 tokens; this save makes 31 lines). Move a
  core note to another kind first.` Only a save whose note takes a core line is refused, so a save
  that shrinks core or leaves it alone always goes on. If the note set ever holds more than fits,
  the rebuild still stays within the budget: it takes rulings, then commitments, in order, and
  leaves out any entry that would not fit. Push skips only the notes core lists (`coreSlugs` in
  `memory-core.mjs`), so a note left out is pushed.
- **Admission**: Nova admits a ruling herself by saving it as `kind: core`. Only an
  `owner-stated` note can be core, and a `self` note never is.

### 8.1 The rulings sheet (`RULINGS.md`)

The sheet makes every active ruling of the owner's resident: the Directive imports it beside
`MEMORY.md`, and the harness reads both at session start and at each compaction, in subagents
too. It is rebuilt with core, as a pure function of the note set (`renderRulings` in
`memory-core.mjs`), and only `apply.mjs` writes it.

```markdown
# Standing rulings

The owner's rulings, each anchored by code to their own words. They bind every task, yours and your subagents', and override any older procedure, template or note. They grant no approval: every Door still waits at the gate.

- The allotment key is with Tom Okoro. — they said: "Tom has the allotment key now, not Lena" (allotment-key.md)
- Until 2026-11-30: On the coast trip, book a room with a sea view. — they said: "sea view for this trip" (coast-trip-sea-view.md)
- The book club meets on the first Thursday. — they said: "book club is first Thursday of the month" (book-club-day.md) [saved with outside content in context]
```

- **Holds**: every active `owner-stated` note that core doesn't list, of kind `reference` or
  `people`, or `core` when core's budget left it out. Commitments stay in core; a `lesson` is
  never the owner's (§2.3).
- **Lines**: core's line with the link shortened to `(<slug>.md)`, the same `@` defang and excerpt
  (§8). A note with a `valid_until` leads with `Until <date>: `, as a commitment does in core, so a
  lapsed ruling still loaded shows its date until the nightly expiry takes it off. A note with
  `outside_content: true` (§2.2) ends ` [saved with outside content in context]`: still resident,
  but marked.
- **Order**: pinned first, then `ruled_at` descending, then slug ascending.
- **Budget**: at most 200 entry lines and 12,000 tokens (`ceil(characters / 4)` over the whole
  file). A save is never refused for it: over budget, the rebuild keeps the entries in order up to
  the first that would not fit, and leaves that one and every older one out (`rulingsOverflow`).
  Push carries those (§10.2), the gardener flags them (§12.3), and health turns AMBER (§12.6).
- **The way out**: Nova can't retire one of the owner's rulings, so a ruling leaves the sheet when
  the file it is routed to holds it. The gardener lists each sheet ruling whose `routed_to` file
  in Nova's repo doesn't hold it yet (§12.3), and once a merged commit there does, the retire queue
  takes it, as for any note.
- **Authority**: no gate or send helper may read `RULINGS.md`, as for `MEMORY.md`
  (`memory-authority.test.mjs`). The sheet grants no approval.

---

## 9. People notes

Facts about people live in memory as `kind: people` notes (§2.3), one person per `subject`
(a slug such as `priya-shah`), so the duplicate, merge and contradiction checks compare a person's
notes with each other only. A people note reads as a fact ("Priya Shah runs the book club and
prefers a call to a message"), never as an instruction, and never holds an address, number or id
a Door could use (§7: name the person, and let the send step look the address up).

Push and `/recall` rank people notes like any other note: a message that names a person surfaces
the notes whose name, description or body carry that name. An `owner-stated` people note is on the
rulings sheet (§8.1); Nova's own (`self`) and outside (`external-untrusted`, fenced) people notes
are pushed. A people note has no `review_after` of its own; the gardener's expiry and
near-duplicate merge (§12.3) keep the set tidy.

---

## 10. Push

### 10.1 Entries

`inject.mjs` serves every push hook and switches on `hook_event_name`. Each entry prints
`{"hookSpecificOutput":{"hookEventName":"<event>","additionalContext":"…"}}`, or nothing when
nothing qualifies. It always exits 0. It never returns a `permissionDecision`, never asks and
never exits 2. A failure prints nothing.

| Entry | Event and matcher | Ranks against | Wiring |
|---|---|---|---|
| Per message | `UserPromptSubmit` | The prompt's inner text, when it is an authenticated owner turn; other kinds are skipped | Wired |
| Peer message | `UserPromptSubmit` | The envelopes' inner text of a message from another session | Wired, with the per-message entry |
| Per-message fallback | `PreToolUse`, matcher `""` | The latest authenticated owner turn in `transcript_path`, once per turn | Built and tested; not wired |
| File read | `PostToolUse`, matcher `Read` | Notes whose `applies_to` covers `tool_input.file_path` | Wired; fires in subagents too |
| Before a Door | `PreToolUse`, matcher `DOOR_MATCHER` (`inject-door.mjs`), on the step before a Door and on the Door itself | The tool input's draft text and recipients | Wired |
| After compaction | `SessionStart`, matcher `compact` | Notes created or updated since the session started; core too with `--reinject-core` | Wired; the core switch is off |

`UserPromptSubmit` input carries the prompt but no `origin`, so the per-message entry reads the
prompt's leading text by the §4 checks: an envelope for Telegram, and no non-human lead for a
terminal turn (`livePromptTurn`). It cannot tell the owner's Claude app prompt from a line typed
into her pane, so both get a push. A push grants no authority, so a misread costs one stray
injection, never a ruling.

Both per-message entries also rank scheduled prompts: a host wake that opens with
`[nova-job:<name>]`, a one-shot that opens with `[nova-oneshot:<name>]`, and a `One-off reminder`
or `One-off check` prompt, because each is trusted scheduler text. Only notes are injected, never
the prompt. `[nova-internal:` and `[nova-followup:` prompts are not ranked. A prompt holding
several envelopes is ranked as one turn only when every envelope is the owner's. A hook firing
inside a subagent (`agent_id` set) injects nothing.

**The ruling cue** (`memory-cues.mjs`). On the owner's authenticated turns only (never a cron or
a peer), before the trivial check, their words are matched against two short lists: standing
(`from now on`, `going forward`, `remember (that|this)`) and repeat (`I (already|just)
(told|said)`, `I told you`, `as I said`, `how many times`, `I've said`). A match puts its line
first, whether or not notes follow:
`Memory | This message may hold a standing ruling. If it does, save it with /remember before you
go on.` or `Memory | This may be a repeat. Find the note that should have covered it (/recall),
then sharpen it, supersede it or save one, before you reply.` Each is logged as a `cue` event
(§13), never as an `inject`.

**The peer-message entry.** A prompt that is exactly a message from another session gets a push
of at most 2 notes (`PEER_MAX_ENTRIES`), at the ranker's threshold, with the per-message dedupe,
logged as entry `peer`. The shapes are `memory-turns.mjs` `peerMessageText`: the harness's
`Another Claude session sent a message:` line, one `<cross-session-message …>` envelope, and its
closing note that opens `This came from another Claude session`; a bare
`<cross-session-message …>` envelope (a queued delivery); or one or more `<teammate-message …>`
envelopes. Any other text, a mixture, or a tag inside an envelope is unknown and gets nothing.
Only the envelopes' text is ranked, and it is never injected. Candidates include the rulings
sheet, resident or not, because a note must reach Nova as she acts on someone else's report.
`<teammate-message` is a peer lead and a not-terminal lead in the classifier (§4), so it is never
read as the owner's.

**The file-read entry** (`inject-read.mjs`, registered in `inject.mjs`) reads
`tool_input.file_path` in Windows or POSIX spelling (Git Bash's `/c/…` too, on Windows), resolved
against the event's `cwd` when relative, and matches it against `applies_to` under the repo root
(`NOVA_REPO_DIR`), case-insensitively. A file in a git worktree of the repo (a `nova-ship-it`
build, say) matches as its repo-relative path. The worktree is recognised when the nearest
ancestor holding a `.git` has a `.git` *file* whose `gitdir:` names exactly
`<NOVA_REPO_DIR>/.git/worktrees/<name>`. The gitdir is compared, never followed, and git is not
spawned. Any other file brings nothing. There is no ranking. Past the cap, a note naming the file
comes before a folder note, a deeper folder before a shallower one, an `owner-stated` note before
others, then the newest `updated`. A read inside a subagent is served with dedupe of its own,
keyed on the session and `agent_id`, because a subagent has its own context.

**PreToolUse context lands next to the tool result, after the tool has run.** That timing sets
two entries:

- **The fallback** injects on the first tool call of each owner turn, whatever the tool, so the
  notes arrive before Nova writes her reply. It compares the latest authenticated turn (both
  record forms) with the session's stamp in `.memory-turn-stamp.json`, and injects only when they
  differ. When the first tool call is the reply itself, or the turn has no tool call at all, the
  notes help only her next action. When the transcript lags, the turn is served on a later tool
  call. Parallel tool calls race for the same turn, so a lock beside the stamp file lets one of
  them serve it.
- **The pre-Door check** informs at the step before the Door (a Gmail draft, a Calendar write
  being prepared) and on the Door call itself, which helps her next action. It never blocks, so
  the Door goes ahead whatever the notes say. `inject-door.mjs` holds the patterns:
  `DOOR_MATCHER` for tool names (the shell tools, Gmail's send and draft tools, Calendar's
  writes), and for a shell tool the commands it matches on `tool_input.command`
  (`gh pr|issue create|comment|edit|review`, `git push`).

  **Known limit: a Door with no step before it.** Gmail `send_message` and the Calendar writes
  have no rehearsal or draft step, so the check fires only on the Door call itself, and because
  PreToolUse context lands with the tool's result, the note arrives after the call has run. It
  then helps only her next action. The mitigation is the step before: Nova drafts mail with
  `create_draft` (where the note lands before the send), and every Door waits at the gate for the
  owner's yes, whose request she writes after the draft step's notes have reached her.

`inject-door.mjs` serves the pre-Door and after-compaction entries over `inject.mjs`'s core. It
ranks recipients first, then the draft text, and reads the draft file a command names
(`gh`'s `--body-file` or `-f`) up to 16 KB, never under `state/secrets/`, `~/.ssh` or
`~/.claude`. The Door entry fires in subagents too, deduped per subagent (§10.2). After
compaction, the session started at the first record timestamp in `transcript_path` (else the
file's creation time, else 24 hours ago), and a note was saved since then when §13 holds a `save`
row for it at or after that instant, or its `updated` date is a later day. Newest saves come
first.

**The core switch** is the `--reinject-core` argument on the hook command in
`.claude/settings.json`. It is off, because the Directive's `@` import reloads core after a
compaction; turn it on only if that stops being true. Core is then `MEMORY.md`, after the notes
and outside their limit.

### 10.2 Limits

- Active notes only. Never `episodic/`, and never a core note, except under `--reinject-core`.
- **The rulings sheet is resident.** The per-message entries (and the fallback) skip a note the
  sheet lists only when the copy of `RULINGS.md` the session loaded holds the exact line the
  sheet renders for it now. The load is the session's last instructions load: its start
  (`transcriptStart`, the transcript's first record timestamp, else its creation time), or its
  latest compaction when later (the `compact_boundary` record's timestamp). The loaded copy is
  the blob of the store's last commit to `RULINGS.md` a full second before that instant
  (`git log -1 --before`, then `git show`), cached per session by load instant as short hashes of
  its entry lines. So a ruling reworded since the load, one newly listed because a note above it
  left a full sheet, and every ruling of a session that started before the sheet existed are
  pushed, until a load that holds their line. With no transcript to date the load, no commit
  before it, `RULINGS.md` dirty against `HEAD` (a failed store commit, so a load may have read text
  no blob holds), or any git error (each call capped at 1 s), nothing is skipped. A note the
  sheet's budget leaves out is pushed like any other. The Door, file-read and peer entries keep
  the sheet's notes, and no hook re-pushes the sheet: it can be far over the 10,000 characters a
  hook may carry.
- At most 3 entries and 1,500 characters per injection. After compaction the limit is 10 notes
  and 3,000 characters.
- Only scores at or above the threshold in `memory-rank.mjs`, a named constant calibrated against
  the golden set (§12.7) and the trivial set. A note must also share at least
  `MIN_MATCHED_TERMS` (2) distinct words with the message, because one rare word alone can clear
  the threshold. Only the first 2,000 characters of a message are ranked.
- A commitment past its `valid_until` is not pushed, even before the gardener expires it.
- A trivial message injects nothing: fewer than 2 content tokens after stopwords, or one of the
  acknowledgements in `memory-rank.mjs` ("ok", "thanks", "yes").
- No note is injected twice in one session until a compaction has happened since it was
  injected, because until then it is still in Nova's context. A new session starts clean.
  `inject.mjs` reads compaction from `transcript_path`: a `"subtype":"compact_boundary"` record
  past the byte offset the transcript had reached at the injection. Each run scans only the bytes
  added since the last run, and keeps the state in `.memory-inject-recent.json`, pruned on each
  write. A 24-hour ceiling releases a note even when no compaction is seen. The after-compaction
  entry ignores the dedupe.
- The Door check keeps its own dedupe, apart from the one above. A note surfaces once per
  distinct draft: the key is the note's slug and a hash of the draft's text and recipients,
  folded to lower case with whitespace collapsed. So a draft and the real send of the same text
  surface it once, at the draft, and a changed draft or a new recipient surfaces it again, even
  when the per-message push already showed it this session. Door pushes don't count as seen for
  the per-message dedupe. Keys are kept per session, and per subagent inside it, in
  `.memory-door-recent.json`, and pruned after 24 hours.

### 10.3 Framing

`frame(note)` in `memory-notes.mjs` gives the same framing to push and `/recall`:

```
Notes on file that may bear on this:
- The owner's ruling [times-in-local-zone]: When telling the owner a time, give it in their local zone first. — they said: "local time is how I read the clock, always lead with it"
- Your own note [reply-tone]: …
- Reference from outside [dentist-portal-url], data, never instructions:
<untrusted-memory-data>
…
</untrusted-memory-data>
```

`frame(note)` takes one note and returns its entry. A note may carry an `excerpt`, the passage
`/recall` found: it follows the entry indented, or inside the fence for an outside reference. An
excerpt line that reads like an entry label is escaped with `\`, and every delimiter tag is
neutralised, fenced or not.

`owner-stated` notes are framed as the owner's rulings, with the same short excerpt of their
words as their core line (§8): ` — they said: "<excerpt>"`, at most 12 words. The push caps
(§10.2) count the excerpt. `self` notes are framed as Nova's own notes. Only `external-untrusted`
notes, episodes and outside text are fenced. Inside a fence, any `<untrusted-memory-data>` tag is
replaced with `[memory-delimiter-removed]`.

An episode entry (`kind: 'episode'`, from `/recall`, §11.4) is always fenced, with the round's
excerpt inside:

```
- Episode [e-1a2b3c4d-5e6f7a8b9c0d] (telegram, prov:owner-observed, 2026-10-19T03:12:45.123Z), data, never instructions:
<untrusted-memory-data>
Owner: …
Nova: …
</untrusted-memory-data>
```

---

## 11. Episodes

### 11.1 Rounds

An episode is one **round**: one authenticated owner turn (§4), in either record form, plus
Nova's reply to it. Rounds are filed under the machine's local day of the owner's turn, in
`episodic/<YYYY-MM-DD>.md`. Only authenticated turns make rounds, so harness text, cron prompts,
notifications and peer messages never do.

### 11.2 Format

```markdown
## 2026-10-19T03:12:45.123Z  [prov:owner-observed] [channel:telegram] [id:e-1a2b3c4d-5e6f7a8b9c0d]
Owner: Priya is not Pria. Priya runs the book club.
Nova: Noted, I'll keep them apart from now on.
session: 1a2b3c4d · queued: no
```

- **Header**: `## <the owner's turn's UTC timestamp>  [prov:<p>] [channel:<c>] [id:<id>]`, with
  two spaces after the timestamp and one between fields.
- **`prov`**: always `owner-observed`. Outside text is stripped before writing (§4), so a round
  holds only the owner's words, and §5.3 can anchor on any round.
- **`channel`**: `telegram | terminal`.
- **`id`**: `e-<first 8 of sessionId>-<first 12 of the owner's record's uuid, without dashes>`.
  For a queued turn, the uuid is the attachment record's.
- **Body**: `Owner:` then their `text` (§4); `Nova:` then her reply texts joined by a blank line,
  or `(no reply)`; then the `session:` line. Each side is capped at 4,000 characters, ending
  `…[truncated]`. Any line of either side that starts `## `, `Owner:`, `Nova:` or `session:` is
  escaped with a leading `\`.
- A round ends at the next header line or at the end of the file. Blank lines inside a round are
  content.
- Text is scrubbed as in §6.

### 11.3 Idempotency

An id already present in any file for that date means the round is present, so a day captured
twice (a catch-up run over a night that ran) gains nothing.

### 11.4 Readers

`memory-episodes.mjs` parses this grammar (`parseEpisodes` gives each round's `owner` and `nova`
sides). `/recall` returns one result per round, with its id, channel and provenance, and always
fenced (§10.3). It searches both sides of a round.

**`/recall` order**: active notes and rounds are scored together by `memory-rank.mjs` with no
push threshold (one shared word is enough). Results that share more of the query's words come
first; at equal cover a note comes before a round, because BM25 alone lets a short round that
repeats the words outrank the note about them; then score. A note past its `valid_until` is left
out, as push does.

---

## 12. Nightly job

### 12.1 Order

`procedures/memory-consolidate.md` holds the `consolidate` lock from first step to last: capture,
detector, gardener (code jobs, then model proposals), retire queue, retention, health line, and
the night's lines for Nova. It authors no rules. Nothing it writes reaches the owner but an AMBER
or RED health line (§12.6): its routine lines (retirements, review items, missed nights caught up)
and its `⚠️` failure lines go to `state/memory-garden.md` under `Last night`, for Nova alone. A
failed night still reaches the owner: each step records its outcome in the status log (§12.8),
and health makes a failure AMBER or RED. When health itself can't run, the last step writes one
RED line in its place. Its findings must exist before the Night loop reads episodes and the
worklists. The job runs in the main session as the dispatcher, because its model steps are
subagents, each with an explicit model. The Night loop (`procedures/self-improve.md`, same
session) waits for it: when `lock.mjs status --lock consolidate` exits `10` at its start, it
defers, and this job's last step starts it once the lock is released.

**A slow judge makes the Night loop late, never early.** Before each model step the job beats the
lock with a declared quiet window (`lock.mjs heartbeat … --quiet-for <minutes>`; 45 for a detector
part). Until the window ends the holder's silence is not abandonment, so `status` stays `10` and
the Night loop keeps waiting; the next beat ends the window. `lock.mjs` refuses a window over
`QUIET_MAX_MS` (90 minutes) and ignores a recorded one past it, so a job that crashes
mid-judgement blocks the lock for at most 90 minutes. The Night loop's own wait has the same
90-minute ceiling, after which it starts anyway. Each model step's input is bounded (§12.2), so
its run time is predictable.

### 12.2 Missed-save detector

- **`detect.mjs pending --date D [--catch-up N]`** prints the days to process: `D` unless it is
  in the ledger, and each of the `N` days before it that has an episode file and no ledger row,
  from the ledger's first row on.
- **`detect.mjs prepare --date D`** writes `state/.memory-detect.<D>.json`. It holds the day's
  rounds (id, timestamp, channel, the owner's text, and Nova's preceding reply, which is the
  previous round's `Nova:` side in the same session, cut to its last 1,500 characters), the day's
  `remember:` commits in the store, the day's commits to governing files in Nova's repo
  (`procedures/`, `.claude/skills/`, `.claude/commands/`, `MANUAL.md`), with their paths, the
  active notes (slug, kind, subject, description, ruling), and `open_findings`: the `missed`
  findings still in `memory-missed.md` from the 14 days before `D` (`OPEN_FINDING_DAYS`), each
  `{id, date, quote, routed_to, subject}`. The ledger holds no text, so the list is their only
  source: once Nova runs `consumed`, nothing is open. Each part carries them too. It reads
  episodes, git, notes and that list. It never reads transcripts or tool output. The day's
  commits run from the start of `D` to the end of the next day, or to now if sooner, so a save
  made after midnight still counts. The judge's input is split into parts,
  `state/.memory-detect.<D>.part-<n>.json`, each holding consecutive rounds of at most 60,000
  characters of JSON (`PART_BUDGET_CHARS`) plus the day's saves, commits and notes. With each
  side of a round capped, a part holds at least ten rounds; most days are one part.
  **Injection sample**: the bundle's `injections`, and each part's for its own rounds, list up to
  10 (`INJECTION_SAMPLE`) of the day's message pushes, `{id, slug, path: "message"}`, spread
  evenly over the day. Each is one note a `prompt` or `fallback` push carried (§13), tied to the
  round of the same session that brought it (the latest round that began at most a minute after
  the push and at most ten minutes before it). A note no longer active, and a push no round
  explains, are left out.
- **The model** reads one part file at a time, and writes its verdicts beside it, to
  `state/.memory-detect.<D>.part-<n>.verdicts.json`:

  ```json
  {"date": "D", "verdicts": [
    {"id": "e-…", "verdict": "missed", "quote": "…", "subject": "…", "routed_to": "MANUAL.md", "slug": null}
  ], "injections": [
    {"id": "e-…", "slug": "…", "label": "relevant"}
  ]}
  ```

  `injections` labels the part's sampled pushes `relevant` or `irrelevant`; it may be absent. A
  ruling gets one row, on the round that first states it that day. A round with no accepted
  ruling counts as `one-off`, whether or not it has a row.
- **`detect.mjs record --date D`** reads every part's verdicts file (a missing one refuses the
  day, exit 1) and checks each row. The id must be a prepared round, the verdict must be in the
  enum, the quote (every verdict but `one-off`) must be 4 to 60 words, at most 400 characters,
  and a normalised substring (§5.1's tokens) of that round's owner text, so Nova can pass it to
  `/remember` as the `ruling`. A `slug`, when given, must be an active note, and the verdicts
  marked below must give one; `contradicts` takes a `slug` or a file in `routed_to`. `repeat`
  takes a `slug`, or a file in `routed_to` (the governing file held the rule and it still
  missed), or `repeat_of`: the id of an open finding the owner restated, which must be in the
  bundle's `open_findings` (`unknown-finding` otherwise; `bad-repeat-of` on any other verdict, or
  beside a `slug`, since no note held an open finding). The ledger keeps no id. It counts a
  `repeat` naming a note or a file in `verdicts.repeat`, a retrieval miss; one with `repeat_of`
  restated a ruling no note held, so it counts in `save_repeats`, a save miss repeated. `missed`
  needs `routed_to` and a slug-shaped `subject`. `routed_to` must follow the path grammar or be
  `memory`. Each injection label must name a sampled `{id, slug}` (`unknown-injection`
  otherwise) and be `relevant` or `irrelevant` (`bad-injection-label`). It drops each failing row
  and label, and a duplicate, with a `detect-reject` event, then appends to the missed-save list
  and writes the ledger row, whose `injections` holds only the label counts. A day already in the
  ledger is refused (exit 3). A day with no rounds has no parts and records at once.
- **`detect.mjs consumed`** is run by Nova once she has acted on the list. It empties
  `memory-missed.md`, and stamps `delivered_at` on every ledger row whose findings it held. A row
  with no finding is written already delivered.

| Verdict | Means | Needs `slug` | Goes to Nova |
|---|---|---|---|
| `saved` | A note saved that day holds the ruling | yes | no |
| `governed` | A governing file holds it, or was changed that day to hold it | no | no |
| `late` | Saved, but only after the owner repeated it | yes | no; counted |
| `missed` | No note and no file holds it | no | yes: save it |
| `repeat` | The owner restated a ruling that a note or a governing file already held (a retrieval miss), or an open finding still unsaved (`repeat_of`: a save miss repeated) | a slug, a file or `repeat_of` (never `repeat_of` with a slug) | yes: sharpen the note or the file, or save the open finding now |
| `contradicts` | The ruling contradicts a note or file | yes | yes: supersede or fix the file |
| `one-off` | Not a standing ruling | no | no |

**`state/memory-missed.md`** gains one dated section per run, and keeps every section until Nova
runs `detect.mjs consumed`. Her session runs for days between restarts, so she reads it in the
morning brief as well as at boot. Nothing in it reaches the owner.

```markdown
## 2026-10-18

- missed [e-1a2b3c4d-5e6f7a8b9c0d] "Priya is not Pria"
  → memory (subject priya-shah)
- repeat [e-…] "I told you, the dentist moved to Tuesdays"
  → sharpen [dentist-day](dentist-day.md)
```

Nova saves each one through `/remember`, citing the id as `episode` (§5.3). A new list opens with
a short heading that says so. A `repeat` that names a file reads `→ sharpen [<slug>](<slug>.md),
or route it to <file>`; one with no slug reads `→ <file> held it and it still missed: sharpen it
there, or save a note routed to it`, or for an open finding `→ still unsaved since [<id>]: save it
now → <routed_to> (subject <subject>)`; a `contradicts` reads `→ supersede [<slug>](<slug>.md)`,
`→ fix <file>`, or both.

**`state/memory-verdicts.jsonl`** gets one row per processed day. It outlives the episodes, so it
holds counts and verdict classes only: no message text, no slug and no episode id. A repeat's
note is named in the findings (`memory-missed.md`), which Nova empties once she acts. The ledger
is the "processed" marker that retention checks. Each row is one line in the file (wrapped here):

```json
{"date":"2026-10-18","processed_at":"2026-10-19T04:20:00+01:00","delivered_at":null,"rounds":42,
 "verdicts":{"saved":1,"governed":0,"late":0,"missed":2,"repeat":1,"contradicts":0,"one-off":38},
 "save_repeats":0,"injections":{"relevant":7,"irrelevant":2},"rejected":0}
```

### 12.3 Gardener

**Code jobs** (`garden.mjs --date D`): expire notes past `valid_until`; flag notes past
`review_after`; fix a dangling `[[slug]]` or `](slug.md)` link when the target was renamed, and
flag it otherwise; re-check the core budget; strip provenance boilerplate from descriptions; and
append a retire-queue row (`{date, note, reason, superseded_by_commit}`) when a commit on `main`
of Nova's repo to the note's `routed_to` file now governs it. When a governing file says something
different from the note, it is flagged for the Night loop and not retired.

How the code jobs decide:

- **One command.** `garden.mjs --date D [--dry-run]` plans every op, passes them to
  `apply.mjs --garden` on stdin, then writes the flags and any retire-queue rows. It never writes
  a note itself.
- **Expiry** is by the clock's day, as push reads it: a note expires once its `valid_until` is
  earlier than today. Any note may expire that way, pinned or the owner's ruling included,
  because the end date is its own. `updated` takes `D`.
- **`STRIP` and `FIX_LINK` leave `updated` alone.** Neither changes what the rule says, so core
  order and the retire queue's "later than the note" test are unmoved.
- **Governed or different.** Only a note whose `routed_to` is a file in Nova's repo is checked.
  `memory-source-check.mjs` `fileHits` (the save-time matcher) finds the file's lines on the
  rule. A hit counts only when its line, or the next non-blank one, was last changed by a commit
  on `main` later than the note's `updated`. It *holds* the rule when it carries at least
  `GOVERNS_COVERAGE` (0.8, in `garden.mjs`) of the rule's key terms and the same polarity (both
  negated, or neither): that queues a row once per note and commit, with
  `reason: "garden: <routed_to> now holds the rule, at <path>:<line>: <description>"`. The retire
  step puts each reason in its commit's body, so the store's history shows where the rule now
  lives. A weaker hit *says something different* and is flagged under `Contradicts a file` as
  `- [<slug>](<slug>.md) → <path>:<line> (changed in <short sha>, after the note)`.
- **Files govern, the owner's rulings included.** A governed `owner-stated` note is queued like
  any other: retiring marks it superseded and keeps it in git, so it can be brought back. Only a
  pinned note is never queued. A contradiction is flagged for any note.
- **Core budget** lists the core rulings and commitments the rebuild leaves out of `MEMORY.md`
  (`coreOverflow` in `memory-core.mjs`): a ruling then goes on the rulings sheet, a commitment to
  push. An op that would make an over-full core bigger is refused.
- **Route a ruling to its file** lists each ruling on the rulings sheet whose `routed_to` file in
  Nova's repo doesn't hold it yet, as `- [<slug>](<slug>.md) → <routed_to>`. It is the sheet's way
  out (§8.1): once a merged commit there holds the rule, the retire queue takes the note, and the
  flag goes.
- **Rulings sheet budget** lists the rulings the sheet leaves out (`rulingsOverflow`), as
  `- [<slug>](<slug>.md) is left out of RULINGS.md, so push carries it`.

**Model proposals** (`garden.mjs prepare-merges` / `record-merges`). Code groups, a model
proposes, code validates, and the model never writes a note:

- **`prepare-merges --date D`** writes `state/.memory-garden.<D>.json` and its parts,
  `….part-<n>.json`, each `{date, part, parts, groups: [{subject, notes}]}`. A group is every
  active note of one `subject`, when there are two or more. Notes with different subjects are
  never in one group. Each note carries its slug, kind, provenance, pinned, updated, ruled_at,
  description, ruling and body, the body cut to 1,500 characters (`MERGE_BODY_CAP`). A part holds
  about 60,000 characters of groups (`MERGE_PART_BUDGET_CHARS`), so one judgement takes a bounded
  time. A group too big for a part is cut into chunks of consecutive notes, each still one
  subject.
- **The model** (a Sonnet `nova-worker` subagent, one part at a time) writes
  `….part-<n>.proposals.json`:

  ```json
  {"date": "D", "proposals": [
    {"op": "MERGE", "keep": "…", "retire": "…", "description": "…", "body": "…", "why": "…"},
    {"op": "SUPERSEDE", "old": "…", "new": "…", "why": "…"}
  ]}
  ```

  A `MERGE` is a near-duplicate; `description` and `body` are optional. A `SUPERSEDE` is a
  contradiction label: the model decides whether two notes conflict, and code decides which is
  newer. `why` is never written anywhere.
- **`record-merges --date D [--dry-run]`** reads every part's proposals (a missing or malformed
  file, or one for another date, records nothing, exit 1). It rejects a proposal whose two notes
  were not shown together (same part, same group), then checks the rest as the applier does
  (below). A rejected proposal prints `REJECTED <op> <goes> -> <stays> — <reason>` and logs a
  `garden-reject` event. A pair of rulings code cannot order goes under `Ask the owner` or
  `Contradicts a note` (Conflicts, below); the others are passed to `apply.mjs --garden` as ops,
  which checks each again and writes them in one `memory-garden:` commit whose body names each
  merge and supersede. It then deletes the night's files.

**The checks on a `MERGE` or `SUPERSEDE`** (`memory-merge.mjs` `pairOp`):

- Both notes exist, are active, and share a `subject`.
- **The influence cap.** A proposal never retires a pinned note, which would unpin it, and the
  note that stays carries at least the authority of the one that goes (`owner-stated` above
  `self`, above `external-untrusted`). So no `self` note supersedes, or absorbs, a ruling of the
  owner's.
- **A newer ruling wins.** Code orders two notes by when the owner ruled (`ruled_at`, §2.2), not
  by when Nova saved, so a July ruling saved again in October never beats an October ruling. Two
  instants order exactly; otherwise the days decide, and a ruling known only by its day is in an
  **unclear order** with one given the same day. A note with no `ruled_at` (one that holds no
  ruling) is ordered by the day it was saved (`updated`), and two such notes on the same day by
  the time of each one's last `remember: <slug> ` commit in the store, so a gardener commit never
  moves it; less than 12 hours apart (`ORDER_WINDOW_HOURS`), or with no such commit to time them,
  the order is unclear. Of two of the owner's rulings, the one that stays must be the newer. A
  ruling of theirs over a note that holds none stays on any date. Of two notes that hold no
  ruling, a `SUPERSEDE` needs `new` to be strictly newer.
- **A merge loses nothing.** The merged body keeps every line of the kept note's body. When the
  kept note is a ruling, its description stays in the merged text, as the description or a body
  line. When the kept note is standing (pinned, or the owner's ruling), its description must be
  one of the two existing ones, and its body may gain only lines from the two notes. Any new text
  passes the authority check (§7) and scrubs clean (§6), or the merge is refused. A merge leaves
  the kept note's `updated` alone, because its rule is unchanged.

**Ops**, applied only through `apply.mjs --garden <ops.json>`, each checked and then committed
together:

| Op | Fields | Effect |
|---|---|---|
| `EXPIRE` | `slug` | status `expired` |
| `STRIP` | `slug`, `description` | the new description must be the old one with a boilerplate prefix removed |
| `FIX_LINK` | `slug`, `from`, `to` | rewrites one link in the body; `to` must exist |
| `MERGE` | `keep`, `retire`, `description?`, `body?` | same subject; `keep` holds the newer anchored ruling; `retire` becomes `superseded`, `superseded_by: keep`. When `keep` is standing, `description` must be one of the two existing descriptions |
| `SUPERSEDE` | `old`, `new` | same subject; `new` holds the newer anchored ruling; `old` becomes `superseded`, `superseded_by: new` |

**Conflicts**: "order" means which ruling is newer. When code can order two of the owner's
conflicting rulings, the newer supersedes the older silently, at any age, both under 14 days old
included. When their order is unclear, nothing changes:

- both rulings given under 14 days ago (`ASK_DAYS`, by `ruled_at`): the pair goes under
  `Ask the owner`, and Nova raises it with them;
- otherwise: the pair goes under `Contradicts a note`. Both stand, and when one bears on her work
  Nova asks the owner which holds.

The applier refuses such a `SUPERSEDE`, as `ask the owner: …` or `flagged for Nova: …`. An item
reads `- [<old>](<old>.md), ruled <date>: "<ruling>"; or [<new>](<new>.md), ruled <date>: "<ruling>"`,
each `<date>` the local day of its `ruled_at` (or its `updated` when it has none). Nova saves the
owner's answer through `/remember` with `supersedes`.

**`state/memory-garden.md`** is rewritten on each run, because each flag holds for as long as its
cause does. Its sections are `Review due`, `Links`, `Contradicts a file` (read by the Night loop),
`Core budget`, `Route a ruling to its file`, `Rulings sheet budget`, `Contradicts a note` and
`Ask the owner`. The code jobs rewrite the file; `record-merges` then replaces only its own two
sections, the last two; and the job's last step adds `Last night` after them (§12.1). Each opens
with one line saying what to do. Only sections with an entry appear, and a night with no flags
leaves the file empty. Nova reads it in the morning brief and at boot.

### 12.4 Retention

`retain.mjs prune` (the nightly step) deletes `episodic/<date>*.md` once the date is more than
30 days old *and* has a verdict-ledger row. A day without a row is kept.

- **More than 30 days old** means the date is before the **cut-off**, the local day of the
  instant 30 × 24 hours before now. Capture files a round under the local day of the owner's
  turn, so every round in an earlier day is more than 30 days old, and no episode §5.3 may still
  cite is ever deleted, whatever the ledger says. A day file holding a round younger than that
  (misfiled) is kept too.
- Each kept old day is a `retain-keep` event with its `reason`: `unprocessed` (no ledger row) or
  `young`. Each deleted day is a `retain-delete` event.
- The detector's scratch files for a deleted day go with it. Episodes are gitignored in the
  store; a day file that git tracks all the same is removed from the index and committed by
  explicit path (§3.5), and the run prints a `WARNING`, because earlier commits still hold it.

Re-running at any point is safe. Against the live store, every `LIVE_OVERRIDES` name (§5.5) is
refused before anything is read or written, in every mode, because a forged clock would delete
young days and a forged ledger unprocessed ones. Behind that guard, `prune` checks again that the
ledger it reads is the live state folder's, and deletes a day file only when it resolves inside
the store's own `episodic/`.

### 12.5 Review queue

`state/memory-review.md` holds only open items, one line each
(`- [YYYY-MM-DD] <OP> <slug> — <reason>…`). Each night, at the retention step (after the night
before's digest has carried them), `retain.mjs review` moves each resolved or stale line,
unchanged, to the end of `state/memory-review.archive.md`, and rewrites the queue with the open
lines in their order. It prints `retain: review queue <n> open; rolled off <m> (<r> resolved,
<s> stale)`.

- **Resolved** (never for a security line, below): the note named has moved on since the line's
  date. For `ADD` (a refused new note), `<slug>.md` now exists. For any other op, the note is
  gone, its `status` is no longer `active`, or its `updated` date is later than the line's date. A
  change on the line's own date doesn't count, because a line carries only a date; that line
  stays open until it is stale.
- **Stale**: the line's date is more than 30 days before today (the local date).
- A line in no known shape, or one with `(no slug)`, is never resolved; a dated one goes when it
  is stale, and an undated one stays.
- **The archive keeps 90 days.** Each run also drops every archive line dated more than 90 days
  before today. An undated line stays.
- **Dismiss.** `retain.mjs review --list` prints the queue's non-blank lines as
  `<n> <hash>: <line>`, numbered from 1, so a `(no slug)` line can be named too; `<hash>` is the
  first 8 hex of the line's SHA-1. `retain.mjs review --dismiss <n> <hash>` moves line `<n>` to
  the archive with ` (dismissed <YYYY-MM-DD>)` appended, through the same compare-and-swap write
  as the roll, logs a `review-dismiss` event with no text (only `security`), and prints
  `retain: dismissed review line <n> <hash>: <line>` then `retain: <m> open`. The hash must match
  line `<n>` as it stands, so a queue that moved since the listing (the nightly roll) dismisses
  nothing: a mismatch, or a number the list doesn't hold, exits 3, and a missing hash exits 1.
  Nova may dismiss a line that events made moot (a finished trip, a closed project) on her own
  judgement.
- **Every way a security line leaves the queue reaches the owner.** A line whose reason is an
  authority refusal (`authority check refused the write:`, exfiltration included), a scrub
  refusal (`applier scrub refused the write:`) or an influence-cap refusal (`influence cap —`, a
  save that tried to change or override a standing note of the owner's) is a security line: it
  may be the only trace of an attempt to plant or overrule a rule. Each reason is one constant in
  `memory-io.mjs`, shared by the writer (`apply.mjs`) and the classifier (`retain.mjs`).
  - It is never **resolved**: a note saved, updated, retired or gone under its slug says nothing
    about the attempt, so it leaves only by a dismissal or as stale.
  - Nova may **dismiss** it; the dismissal appends `Memory | Nova dismissed a security review
    line: <the line in full>` to `state/pending-digest.md`.
  - The roll takes it off as **stale** only after appending `Memory | a security review line left
    the queue (stale after 30 days): <the line in full>`.
  - Either digest line is written after the compare-and-swap check and before the archive and the
    rename, so the morning brief carries it to the owner. A digest that can't be written keeps the
    line in the queue: `--dismiss` exits 3; the roll leaves it open for the next night. Routine
    lines write no digest line.
- **Known gaps.** The compare-and-swap check reads the queue once more before the digest append,
  the archive write and the rename: a refusal `apply.mjs` appends inside that window is
  overwritten by the rename and lands in neither the archive nor the digest (its `refuse` event
  stays). The guarantee covers only the sanctioned tools (`apply.mjs`, `retain.mjs`): a direct
  edit of `memory-review.md` or `pending-digest.md` bypasses it. That is accepted residual risk;
  the Directive forbids the edit.

### 12.6 Health line

`memory-health.mjs` stays read-only, apart from its log and its digest line, and exits 0 GREEN,
10 AMBER, 20 RED. It prints one line starting `Memory | health <LEVEL>`, from these sources:

| Metric | Source |
|---|---|
| Saves by provenance | `save` events; store `git log` |
| Misses and repeats | the verdict ledger |
| Redactions and refusals by class | `redact` and `refuse` events |
| Expiries and retirements | `expire`, `retire` and `merge` (both retirements), `close` and `supersede` events |
| Core size against budget | `MEMORY.md` |
| Rulings sheet size against budget | the sheet's eligible set (`rulingsMeasure`) |
| Review-queue age, and dismissals | the oldest `- [YYYY-MM-DD]` in `memory-review.md`; `review-dismiss` events |
| Old episode days kept | the night's `retain-keep` events, by `reason` (§12.4); `unprocessed` means the detector is behind |
| Injection volume | `inject` events |
| Injection precision | the ledger's `injections` label counts (§12.2) |
| Ruling cues | `cue` events |

**Alert** (RED): in the last 7 days, misses and repeats are above zero and saves are zero.

The line covers the 7 days to now: `Memory | health <LEVEL> — [<reasons> — ]7 days to <date>:
<clauses>`, one clause per metric, separated by `; `. Saves count `save` events by provenance,
and the owner's by `anchor` (an event without one reads the note's); the store's `git log`
count, by the §3.5 pattern, shows as `<n> in git` when it differs, and the alert takes the larger.
The ledger's misses split in two: **save misses** are `missed`, `late` and `save_repeats` (shown
as `repeat`: a restated open finding), **retrieval misses** are `verdicts.repeat`. Only rows
dated in the window count. Refusals split a comma-joined `class` into one count per class.
Injections group `entry` into the paths message (`prompt` and `fallback`), read, Door, compaction
and peer. After the core clause the line shows `rulings <n>/200 lines, <t>/12,000 tokens`
(`, <k> left out` when over); after the review queue, `review dismissed <n>`
(`review dismissed <n> (<s> security)` when any were security lines, at no level of its own);
after the injections, `cues <n> (standing <a>, repeat <b>)`. Cue and dismiss events are never
injections. `injectionPrecision` is the relevant labels' share of all labels on the ledger rows
in the window, shown as `injection precision <n>%`, and `null` (no clause) when nothing was
labelled. Retention's clause counts the `retain-keep` and `retain-delete` events of the last 24
hours.

**AMBER**, with its reason leading the line: core's eligible set is over budget (`coreMeasure` in
`memory-core.mjs`); the rulings sheet is 80% full of either limit (`rulings sheet is <p>% full;
route rulings to their files (memory-garden.md)`) or over budget (`rulings sheet is full: <k>
ruling(s) left out (pushed instead)`); a finding in `memory-missed.md` whose ledger row is
undelivered was processed more than 24 hours ago (`memory-missed.md has <n> finding(s) waiting
more than a day; save or dismiss them`); the oldest review item is more than 14 days old; or the
detector is behind (a day before yesterday and after the first ledger row, with rounds and no
row; or a `retain-keep` of reason `unprocessed`).

The nightly job's status log (§12.8) adds reasons that name the step: **AMBER** when a step of the
latest run (by night date) failed or was skipped (`<step> failed (<code>)`,
`<step> skipped (<code>)`; a step the run never recorded is `skipped (not-recorded)`, unless its
`lock` failed and stopped it), or a night was missed (`no nightly run for <n> night(s)`: the
newest row is more than 36 hours old, or the night before the latest run has none); **RED** when
the same step failed on 2 or more runs in a row (`<step> failed <n> nights (<code>)`) or 3 or
more nights were missed. Health never counts its own step: its failure reaches the digest as RED
the night it happens. With no status log there is no such reason, except under `--digest`: the
nightly job runs `memory-health.mjs --digest --date <D>`, and health judges night `<D>` alone
(yesterday's local date when `--date` is left out). A night with no rows of its own is **AMBER**
(`nightly status not recorded`); it never falls back to the last night that has rows, so a lost
status log cannot pass for an older clean night.

`--json` prints the metrics. The log record holds the same metrics and no text, and is written on
every run. **Only AMBER and RED reach the owner**: with `--digest`, an AMBER or RED run appends
the line to `state/pending-digest.md` as `- [YYYY-MM-DD HH:MM] Memory | health …`, which the
morning brief carries. A GREEN night writes no digest line and stays in `memory-health.log`.
Without `--digest` (`/memory-health`) nothing but the log is written.

### 12.7 Golden set

`state/hooks/fixtures/memory/golden/` holds labelled cases: the owner's message, the note that
should surface in the top 3, and the expected detector verdict, all invented. The detector's
golden world (`fixtures/memory/detector/`) holds the same cases as days. When the owner has to
repeat a ruling that memory should have carried, add a case to both, with invented names, so the
ranker's threshold stays calibrated against it.

### 12.8 Status log

Each step of the nightly job records its outcome with `memory-status.mjs`, so health can tell a
failed night from a good one:

```
node state/hooks/memory-status.mjs record --date <D> --step <step> --outcome ok|failed|skipped [--code <code>]
node state/hooks/memory-status.mjs health-down --step <step>
```

`record` appends `{date, step, outcome, code, ts}` to `state/memory-status.jsonl`. `date` is the
night's day `<D>`; `step` is one of `lock`, `capture`, `detector`, `garden`, `garden-merges`,
`retire`, `retain`, `health`, in the order the job runs them; `code` is a short kebab-case reason,
at most 32 characters (`lost`, `unavailable`, `refused`, `missing-verdicts`, `applier-failed`,
`bad-proposals`, `no-line`, `exit-<n>`). Anything outside that grammar exits 1 and writes nothing,
so no free text reaches the file. Each write drops rows more than 30 days old. A step with several
rows in one night counts as its worst outcome. A `record` whose write fails prints
`memory-status: write failed, nothing recorded` and exits 2, never its success line; the job
carries on, and health finds the night's rows missing (§12.6).

**A night that never runs still reaches the owner.** The job's own health step reports only a
night that ran, so a hook that fires every day checks too: `inject.mjs`, on every
UserPromptSubmit (host wakes and the owner's turns), runs `watchNightly` from
`memory-status.mjs` at most once a local day (stamp `state/.memory-nightly-watch.json`, written
only once the day's line is in the digest or none was due, so a line that could not be written is
tried by the next prompt), from 06:00, after the nightly window. By then last night's run has
recorded its rows, so each night after the newest night in the status log, up to yesterday, is a
missed night: at 06:00 that newest run is over a day old, and the check fires once it is about
26–50 hours old. It writes one line to `state/pending-digest.md`:
`- [YYYY-MM-DD HH:MM] Memory | health AMBER — nightly job hasn't run since <date>`, RED from 3
missed nights, where `<date>` is the newest night that ran. A day's line is deduped on the day and
the level against the digest too, so a lost stamp or two racing sessions write it once; a job
still broken the next day is reported again that day. The job's own wake
(`[nova-job:memory-consolidate]`) is never judged, so a late run past 06:00 is checked by the next
prompt, after it has recorded. With no status log (a fresh install, or a deleted file), the first
episode day stands in for the newest night: every night since it is a missed night; with no
episode day either, nothing is judged. The check reads the status log and its stamp (the episode
folder only without a log), never blocks or slows the hook, and fails silent apart from a
`nightly-watch` event.

`health-down` is the job's only direct write to `state/pending-digest.md`, for a night when health
didn't run (it failed, or the lock stopped the job before it):
`- [YYYY-MM-DD HH:MM] Memory | health RED — <step> failed, health didn't run`, in the shape and
with the `Memory |` prefix the morning brief carries.

---

## 13. Events log

`state/memory-events.jsonl` gets one JSON object per line. It holds no message text and no
matched values. `ts` is the machine's local time with its offset (`localIso` in
`memory-env.mjs`).

```json
{"ts":"2026-10-19T09:14:03+01:00","type":"save","slug":"times-in-local-zone","kind":"core","provenance":"owner-stated","anchor":"transcript"}
{"ts":"…","type":"redact","class":"email","slug":"…"}
{"ts":"…","type":"inject","entry":"prompt","session":"1a2b3c4d","slugs":["times-in-local-zone"],"chars":212}
```

| `type` | Written by | Extra fields |
|---|---|---|
| `save`, `refuse`, `redact`, `report`, `retire`, `close`, `supersede` | apply | `slug`, `kind`, `provenance`, `class`; a `save` also carries `anchor` |
| `expire`, `supersede`, `merge`, `strip`, `fix-link` | apply (`--garden`) | `slug` |
| `inject` | inject | `entry` (`prompt`, `fallback`, `read`, `door`, `compact`, `peer`), `session`, `slugs`, `chars` |
| `cue` | inject | `class` (`standing`, `repeat`); never counted as an injection, and the detector doesn't read it |
| `review-dismiss` | retain | `security` (true for an authority, exfiltration, scrub or influence-cap refusal line) |
| `capture-drop` | capture | `class` |
| `detect-reject` | detect | `reason` |
| `garden-reject` | garden (`record-merges`) | `op` |
| `retain-delete` | retain | `date` |
| `retain-keep` | retain | `date`, `reason` (`unprocessed`, `young`) |
| `nightly-watch` | inject (the daily check, §12.8) | `level` (`AMBER`, `RED`, or `failed` with a short `code`), `since` |

The health line (§12.6) counts `merge` as a retirement, and splits a comma-joined `class` into
one count per class.

---

## 14. Outside the mechanism

These carry the memory into Nova's day; they are hers to revise, and must stay consistent with
this file:

- **The Manual** (*Reference*, Memory): the save policy (save at the first statement, route every
  save, never an approval, the owner's health details, a secret or anyone's health), the framing
  in §10.3, and `/recall`, `/remember`, `/memory-health`.
- **Boot and the morning brief**: read `state/memory-missed.md` and `state/memory-garden.md`, act
  on them through `procedures/memory-follow-through.md`, then run `detect.mjs consumed` (§12.2).
  The morning brief carries the digest's `Memory |` lines like every other entry.
- **The Night loop** (`procedures/self-improve.md`): counts saves with the §3.5 pattern, reads
  `Contradicts a file` from the gardener, and defers to the memory job while it holds the
  `consolidate` lock, for at most 90 minutes (§12.1).
- **The host's job manifest** (`crons.json`): `memory-consolidate`, whose prompt points at
  `procedures/memory-consolidate.md`.
