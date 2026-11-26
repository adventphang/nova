# Approvals register

Every Standing approval of the owner's that is in force. The Directive (*Standing approvals*)
says how an entry is granted, binds and ends; this file holds only the live ones. Git keeps every
retired entry: `git log -p APPROVALS.md`.

Append a new entry at the end, numbered with the Next id, and raise the Next id in the same
commit. Retire an entry by deleting it whole, in its own commit. A grant or a narrowing is a Door:
the gate guard (`.claude/hooks/gate-guard.mjs`) lets it through only after the owner's yes;
a retirement needs none. The Night loop never edits this file.

Next id: A1

**Entry format**

```
## A<n> — <Door>: <short title>
- Scope: <exactly what is covered; anything beyond is a Gate item>
- Expiry: <date> | when <condition>, or <date> | until revoked
- Granted: <YYYY-MM-DD>, on the owner's yes
```

The entry is exactly what the owner saw with its gate code: nothing is added after the yes. The
yes's Telegram message id goes in the commit message:
`approvals: grant <slug> (owner yes, Telegram <id>)`.

A scope names its procedure. The procedure holds the hard limits; this register holds only the
approval.

---
