# Scrub precision fixture

`cases.json` is the labelled set `scrub.precision.test.mjs` runs through a `/remember` save
(`apply.mjs --remember`, as a process, against a throwaway store). It measures the scrub:
refuse credentials only, redact everything else, and say where.

Nothing here is real. Every name, address, number, id and password is invented. The
credential seeds are placeholders (`{{GITHUB_TOKEN}}`, `{{JWT}}`, `{{OPAQUE}}`,
`{{AWS_KEY_ID}}`) that the test builds at run time, so this folder holds no secret-shaped
string a scanner would flag.

| Set | Each case | Must |
|---|---|---|
| `lookalikes` | A note with a shape a stricter scrub would wrongly refuse (`looksLike` names the classes it resembles; `shape` says why). | Save. `expectRedacted` lists the classes redacted on the way. |
| `credentials` | A body carrying one fake credential of `class`. | Be refused, with that class, its position and a suggestion, and never print the value. Nothing is written. |
| `phi` | A body where a health term meets an identifier, including a reference to the owner (the owner, Owner). `identifying` lists words that must not survive. | Save, with the sentence redacted as `phi`, and none of `identifying` in the note or the output. |
| `mustPass` | A note that only looks risky, such as business words in a sentence about the owner. | Save verbatim. |
| `phiOwnTurn` | Sentences in the owner's own turn, where first person (I, my, me) is the owner. Checked through `phiSpans(text, { ownTurn: true })`, as capture calls it. | `redacted` pair only in the owner's turn; `passes` never pair. |

Add a case whenever the scrub wrongly refuses a save, or lets one through that it should
have caught.
