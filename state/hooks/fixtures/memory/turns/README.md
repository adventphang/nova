# Turn-shape fixture

`records.jsonl` holds one transcript record per shape that `docs/memory/formats.md` §4 names,
in the forms Claude Code writes them (`type: "user"` records and `queued_command`
attachments). `memory-turns.test.mjs` checks the classifier against every line,
`capture.test.mjs` checks that no line that isn't the owner's makes an episode, and quote
anchoring and the authority checks reuse it.

Each line is a record plus two fields the classifier ignores:

- `_case`: the shape's name.
- `_expect`: what `classifyRecord` returns for it (`kind`, `authenticated`, `channel`, `queued`,
  and for an authenticated turn `text` and `pasteShaped`), or `null` for a record that
  carries no turn.

Nothing here is real. The owner's Telegram chat id is the fake `100200300` (tests set
`NOVA_OWNER_CHAT_ID`), another chat is `999000`, and every name, path and id is invented.

Add a line whenever a new record shape turns up in a transcript. An unknown shape must
classify as not the owner until a line here says otherwise.
