# Back her up to GitHub

**What this gives you:** an off-machine copy of her behaviour and her memory, pushed every night,
so a dead laptop is not the end of her.

**Before you send it:** have a GitHub account. Both repos will be private.

## The prompt

```
Set up an off-machine backup of yourself on GitHub.

1. Check whether this repo and your memory store already have a remote named origin. If both do,
   tell me where they point and stop.
2. Otherwise get the GitHub CLI working (gh auth status). If it is missing or logged out, tell me
   what to install or type, and wait.
3. Show me the plan: two new PRIVATE repos, their names, and which folder goes to each. Creating
   them is a Door, so wait for my yes.
4. After my yes, create them, add each as origin, and push main.
5. Set backupConfirmed to { "nova": true, "memory": true } in config/nova.json, run node ops/backup.mjs --dry-run to show
   the nightly backup will push both from now on, and check that the first push holds no secrets
   (nothing from state/).

Test it: show me both repos are private and up to date.
```

## Doors and approvals

Creating the GitHub repos and the first push are Doors, so she asks first. The nightly pushes after
that are part of her built-in backup job.
