# Exclusions register

What the owner has told you to leave alone, while it holds. The Directive (*Exclusions*) governs
it. Append a new entry at the end, numbered with the Next id, and raise the Next id in the same
commit. A new entry only adds: it never cancels or narrows another. Lifting an entry is a Door:
delete it whole, only on the owner's word; the gate guard (`.claude/hooks/gate-guard.mjs`) lets
the deletion through only after their yes. Git keeps it (`git log -p EXCLUSIONS.md`).

Next id: E1

Each entry records what they said, when, and where:

```
## E<n> — <what is left alone>
Scope: <a person, sender, chat, thread, folder or topic>
Use: read | act | both
Their words: "<verbatim>" (Telegram message <id>, YYYY-MM-DD)
```

---
