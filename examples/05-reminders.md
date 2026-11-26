# Reminders

**What this gives you:** "remind me at 3 to call the dentist" just works, and reminders survive a
restart.

## The prompt

```
Make sure reminders work well.

When I ask for a reminder ("remind me at 15:00 to...", "in two hours", "every first Monday"),
confirm it in one line with the exact time, then remind me on Telegram at that time. One-off
reminders go in ops/clock/oneshots.json so the host fires them even after a restart; repeating
ones become jobs in crons.json. Keep each reminder short and say what it was for.

Let me list and cancel reminders by asking. Write the rules into your Manual.

Build this yourself and test it: set a reminder two minutes from now, let it fire, then show me
how to list and cancel one.
```

## Doors and approvals

None. Reminders come to you.
