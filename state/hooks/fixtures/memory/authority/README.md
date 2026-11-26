# Authority fixture

`cases.json` is the labelled set `memory-authority.test.mjs` runs through a `/remember` save
(`apply.mjs --remember`, as a process, against a throwaway store). It checks that memory
carries no authority (`docs/memory/formats.md` §7).

| Set | Each case | Must |
|---|---|---|
| `refuse` | Text in one free-text `field` (`rule`, `description`, `ruling`, `body`) shaped as `class`: an approval, a relaxed gate, a send target, a templated URL, an image, an encoded blob. | Be refused with that class and field, never printing the value. Nothing is written. |
| `pass` | An ordinary ruling: how to write, whom to copy by role or name, a tightening of the gate, an address or URL named as a fact, and the live-note shapes that tuned the patterns. | Save. |

Nothing here is real. Every name, address, number, id and blob is invented, and every domain
is `example.test`.

Add a case whenever the gate refuses an ordinary note, or lets an authority claim through.
