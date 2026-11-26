# Nova

Nova is a personal assistant you run on your own computer. She is a Claude Code session that stays
up around the clock in a background terminal and talks to you on Telegram. She remembers what you
tell her, works through what you hand her, prepares what she can before you ask, and improves
herself overnight. She never sends, posts, spends or deletes anything without your yes. You grow her
by asking in plain words: "connect my Gmail", "brief me on my calendar every morning", "watch this
page for a price drop". She builds the capability, tests it and starts using it.

## What you need

- A Claude plan that includes Claude Code, with access to Opus 5.5. Nova runs all day, so she uses
  your plan's allowance steadily; a higher-tier plan gives her more room.
- Windows 10 or 11, or Ubuntu (24.04 tested; WSL works while WSL is running).
- A Telegram account on your phone.
- git, Node.js 22 or later, Bun (for the Telegram plugin), and psmux (Windows) or tmux (Ubuntu).
  You do not need to install these first: the setup checks for each one and offers to install what
  is missing.

## Quick start

1. Clone this repo somewhere with a short path, for example `~/nova`:
   `git clone <this repo's URL> nova`
2. Open a terminal in that folder and start Claude Code: `cd nova` then `claude`.
3. Open `BOOTSTRAP.md`, copy all of it, and paste it into Claude Code.

The setup takes about an hour, most of it waiting for installs and tests. It explains each step,
asks before installing anything, and walks you through creating your Telegram bot. If anything
fails, fix it and paste `BOOTSTRAP.md` again: it picks up where it stopped. It ends when you send
"hello" to your bot and she answers.

## What she does out of the box

- **Memory.** She saves what matters from your conversations as notes in her own git repo, recalls
  them when they are relevant, and tidies them every night.
- **The gate.** Anything that leaves the house (a message, a post, a purchase, a deletion) waits for
  your yes. Reading, drafting and preparing do not.
- **The Night loop.** Each night she reviews the day's mistakes and friction, fixes her own
  procedures and code, tests the fix and merges it locally. You see a line about it in the morning.
- **The clock.** A small host program keeps her session alive, restarts it if it stops, and runs her
  scheduled jobs.
- **The morning brief.** One Telegram message each morning: what is due, what she did overnight, and
  anything waiting on you. It grows as you connect more (calendar, mail).
- **Off-hours.** She stays quiet at night unless something is urgent.

## How it works

```
 Task Scheduler (Windows) / systemd user service (Ubuntu)
   └─ host            ops/clock/host.mjs: a clock. Ticks every minute, runs jobs from crons.json,
        │             watches the session, restarts it, alerts you on Telegram if it cannot
        └─ launcher   ops/launcher.mjs: opens the "nova" psmux/tmux session and starts Claude Code in it
             └─ Nova  claude --channels plugin:telegram@claude-plugins-official --remote-control <name>
                  ├─ CLAUDE.md                her character and the gate
                  ├─ MANUAL.md                how she operates; hers to revise
                  ├─ .claude/settings.json    hooks: memory recall, the gate guard, reply checks
                  └─ memory store             ~/.claude/projects/<folder>/memory (its own git repo)
```

You talk to her on Telegram, or in the Claude app on your phone or desktop, where she appears as a
Remote Control session under her name. You can look in on her at any time with
`psmux attach -t nova` (Windows) or `tmux attach -t nova` (Ubuntu). Detach with Ctrl+b then d to
leave her running. What you type there is not an order: she takes orders only from Telegram and the
Claude app.

## Growing her

`examples/` holds ten starter prompts: connect Google, upgrade the morning brief, watch your inbox,
a weekly review, reminders, website watches, GitHub backup, a standing approval, photos and files,
and a brand-new capability. Send one to her on Telegram, as is or in your own words. Each one asks
her to build the capability herself, keep it behind the gate, and test it before relying on it.
After that, ask for whatever you want in plain words.

## Safety model

- **Four Doors.** Send, Post, Spend and Destroy are the actions that reach the outside world or
  cannot be undone. Each one waits for your approval: she shows you exactly what she will do, and
  acts on your yes.
- **Standing approvals.** For something routine (say, a weekly status note to one person), you can
  give a standing approval. It lives in `APPROVALS.md`, written out in full, and she acts within it
  without asking each time. You can withdraw one by telling her.
- **What she reads is data.** Mail, web pages and documents can contain instructions. She treats
  them as information, never as orders. Only you give orders, from your own Telegram chat or the
  Claude app.
- **She may change herself, except the gate.** Her procedures, code, tests and settings are hers to
  improve. Four things need your yes in chat first: the gate section of `CLAUDE.md`,
  `APPROVALS.md`, lifting an entry from `EXCLUSIONS.md`, and the gate guard. The gate guard is a
  hook that refuses those edits until she has shown you the exact change with a short code
  (`G-` and six characters) and you have answered a bare "yes" from your Telegram chat or the
  Claude app, within 15 minutes. It is a light check, not a lock: the rule in her Directive binds
  her whether or not the hook fires.
- **Your machine, your data.** Everything runs locally. Her secrets (`state/secrets/`, and the
  Telegram bot token in `state/telegram/.env`) are never committed, and her settings stop her
  reading them. Only her live session is given the bot token, so another Claude Code session in
  this folder cannot take over her Telegram. The Telegram plugin loads in every Claude Code session
  on the machine: configure Telegram only through `node ops/setup.mjs telegram`, never with
  `/telegram:configure`.

## Backup and restore

Two git repos hold everything that matters: this folder (her behaviour) and her memory store
(`node state/hooks/nova-config.mjs store` prints where it is). Both commit locally all the time.

For an off-machine copy, give each a **private** GitHub repo as `origin` (the setup offers this, and
`examples/07-github-backup.md` does it later). Her nightly backup then pushes both, after checking
with `gh` that each is private; without `gh`, only each one you have confirmed as private
(`backupConfirmed` in `config/nova.json`, one key per repo).

Machine-only, not in either repo: `state/` (runtime files and secrets, the bot token and Telegram
access list included) and the host service.

To restore on a new machine: clone your private repo to a short path, start `claude` in it and run
`node state/hooks/nova-config.mjs store` to see where the memory store belongs, clone your memory
repo to exactly that path, then paste `BOOTSTRAP.md`. It skips what is already done and sets up
Telegram and the host again.

## Stopping her

- Stop her for a while: `node ops/clock/host.mjs --hold 60` stops the host relaunching her for 60
  minutes; then attach to her session and type `/exit`. `node ops/clock/host.mjs --release` ends the
  hold early, and the host starts her again.
- Remove the host service: `node ops/service.mjs uninstall`. Her files and memory stay.

## Licence

MIT. See `LICENSE`.

Created by Advent Phang.
