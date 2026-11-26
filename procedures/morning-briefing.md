# Procedure: the morning briefing

{{ASSISTANT_NAME}}'s daily brief to {{OWNER_NAME}}: one short Telegram message carrying what
the night left for them and what is due today. It works with nothing connected (the digest,
the ledger, the Night loop and memory lines) and adds a section for each source
{{OWNER_NAME}} has connected (a calendar, a mailbox). A morning with nothing to say sends
nothing.

## Where it runs

In the **main session**, inline: the reads are light and the Telegram send is yours alone.
The `morning-briefing` job starts it; {{OWNER_NAME}} can also ask for it at any time.

## Steps

0. **Sent already?** Take today's date with `date +%F`. If `state/morning-brief/<date>.sent`
   exists and this run is the scheduled job, stop: send nothing, say nothing. If
   {{OWNER_NAME}} asked for the brief, run it anyway: their ask always gets an answer.
1. **Collect the digest.** Read `state/pending-digest.md`. An entry is any non-blank line that
   is not a `#` heading. Sort every entry into one of three legs, by its text alone (open
   nothing else to build them):
   - **Night loop:** lines containing `Night loop |`: shipped Lessons, Gate items, stopped
     Lessons, rolled-over Lessons, the Monday `week:` line.
   - **Memory:** lines containing ` Memory | ` (with the spaces): health lines and save
     reports.
   - **Overnight:** every other entry.
   **Done when** every entry is in exactly one leg.
2. **Today's ledger.** `node ops/ledger/ledger.mjs list --today`: the open promises whose
   look-again time falls before midnight tonight. Each is one line in plain words.
3. **Connected sources.** For each source {{OWNER_NAME}} has connected and this procedure
   names below (*Connected sections*), read today's items. One source failing never blocks
   the brief: send what you have and note the gap in one line ("calendar unreachable this
   morning").
4. **Compose,** short, in your voice (the Persona):
   - Header: `<Weekday>, <D Month>`.
   - A section per leg or source that has something, in this order: connected sections,
     **Due today** (step 2), **Night loop**, **Memory**, **Overnight**. A section with nothing
     is left out entirely.
   - `⚠️` lines lead their section; the most urgent section leads the message.
   - Plain words, compact: several lines from one job become one line. Add no fact a digest
     line lacks. Drop machinery ids (commit hashes, job and file names), except the Night
     loop's short sha on a shipped line.
   - **Gate items, whole brief:** every Gate item in any section is shown in full. Number them
     once across the brief (1, 2, 3) so "yes 1, 3" is unambiguous.
   - Nothing in any section and nothing connected says anything: send nothing, and go to
     step 6.
5. **Send** with the Telegram `reply` tool to {{OWNER_NAME}}'s chat (`ownerTelegramChatId` in
   `config/nova.json`). After a successful send:
   - Write `state/morning-brief/<date>.sent` holding the send time (create the folder if
     needed), and delete any marker more than 7 days old.
   - Remove from `state/pending-digest.md` exactly the entries step 1 collected (the carry
     rule in `MANUAL.md`, *Boot routine*: one occurrence per carried line, earliest first;
     re-read the file just before the write; write a temp file in `state/`, then rename).
   A failed send writes no marker and removes nothing, so the next boot or tomorrow's brief
   still carries them.
6. **Memory follow-through,** whether or not anything was sent, unless step 0 stopped the
   run: run `procedures/memory-follow-through.md`. Its questions for {{OWNER_NAME}}, held
   overnight, go out now, and only after a successful send (or when step 4 had nothing to
   send).

**Done when:** the brief is sent and recorded (or there was nothing to send), the carried
entries are gone from the digest, and the follow-through has run.

## Connected sections

None ship. When {{OWNER_NAME}} connects a source that belongs in the morning brief (a
calendar, a mailbox: `examples/`), add one subsection here naming the tool, the read, the
section title and how each item renders, through `nova-ship-it`. Reads only: the brief never
writes to a connected source.

## Privacy

What the brief shows is {{OWNER_NAME}}'s own data going back to them on their own channel.
Never copy calendar or mail contents into the memory store, the digest or git; the brief
writes only the sent marker and the digest removal (both under `state/`, ignored by git).
