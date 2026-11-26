# 0003. A host outside the session, and the host is only a clock

## Status

Accepted.

## Context

Nova is one long-running Claude Code session. A session can crash, hang, lose its Telegram link or be ended by a
reboot, and it cannot watch or restart itself. Claude Code's own scheduled prompts (`CronCreate`) live only as long as
the session that made them, so they cannot be the schedule of something meant to run around the clock. The owner must
not have to notice any of this.

## Decision

**A host process outside the session.** `ops/clock/host.mjs` runs as a per-user service (`ops/service.mjs`: a Task
Scheduler task on Windows, a systemd user service on Linux) that starts it at logon or boot and again within minutes if
it dies. Every minute it looks at the session through three facts only (its activity stamps, the process table through
Claude Code's session registry, and its multiplexer pane), relaunches it through the launcher when its process is
gone, and tells the owner on Telegram, through fixed templates, when it is down, stuck or back. It never kills the
session, never answers a screen it does not know, and never reads a transcript to decide anything but a restart.

**The host is only a clock.** It reads `crons.json`, `ops/clock/oneshots.json` and `ops/clock/config.json` every tick
and wakes the session with each due job's own prompt, by its inbox socket or, failing that, a line typed into its
pane. It runs no check of its own and reads no source: Nova does the work, the host keeps time. Keeping business logic
out of the host keeps the part that must never fail small, and means every capability lives where Nova can improve it.
Catch-up rules (`skip`, `once-within`) decide what a slot missed while the session was down becomes, and the host log
is the ledger that stops a slot firing twice across host restarts.

**A restart needs the owner's quoted word.** The only time the host types a command into the pane is a restart, and
only when Nova's request quotes, whole, a recent authenticated message of the owner's that is a plain order to restart,
checked against the transcript with the memory system's own anchor code. One word restarts once. Anything else is
refused, so nothing Nova reads, and nothing written into the state folder, can restart her.

**Only the launcher's session is Nova.** Any `claude` started in the repo loads the same settings and hooks: the
installer, a session the owner opens to look around, a `claude -p`. The launcher's launch command alone sets
`NOVA_LIVE=1`, the session-stamp hook records `live` in each stamp from it and writes the inbox record only for that
session, and the watchdog, the launcher's running-elsewhere check and the wake never count a session whose stamp says
otherwise (`ops/clock/live.mjs`). Another session in the repo is never woken, never taken for her, and never holds her
launch back.

**Telegram is hers alone.** The plugin's state folder is `state/telegram/` (gitignored): the bot token (`.env`), the
allowlist (`access.json`), `bot.pid`, and the `inbox/` the plugin saves photos and files to. It sits outside
`state/secrets/` so she can read that inbox; settings deny Read and Edit on `.env` and `access.json` alone. Only the
launcher passes `TELEGRAM_STATE_DIR` pointing there to her session. The plugin is installed at user scope, not in the
project, so it loads in every Claude Code session on the machine; every other session uses the plugin's default folder,
which holds no token, and never polls her bot, as long as nobody configures Telegram there (`/telegram:configure`
would put her token in it). Telegram is configured only through `ops/setup.mjs telegram`. A child Claude she starts
goes through `ops/child-claude.mjs`, which drops `NOVA_LIVE` and `TELEGRAM_STATE_DIR`: a child holding the folder
would start a second poller, and the plugin ends the running one on start. Setup pairs the owner without the plugin:
the owner messages the bot, and `ops/setup.mjs telegram` reads the sender from the Bot API and allows that id alone.
Once an owner is paired it refuses to pair again unless given `--replace`, and the gate guard holds that run for the
current owner's yes (ADR 0005). The launch command also turns on Remote Control under her name, so the owner
reaches her from the Claude app.

**A terminal multiplexer for the session.** The session runs in a detached psmux (Windows) or tmux (Linux) session
named `nova`. That gives the session a real terminal no window owns, lets the owner attach to see exactly what Nova
sees (`psmux attach -t nova` / `tmux attach -t nova`), lets the launcher answer only allowlisted start-up dialogs, and
lets the host read the screen and type the few lines it ever types. Claude Code's own first-run prompts (trust this
folder; allow the external imports of her memory) are the owner's alone: the launcher knows them by their stable text and
stops with `first-run-prompt`, pressing nothing, and the bootstrap has the owner accept both once before the host is
installed. `--dry-run` draws its own stand-in dialog, so a dry run never meets those prompts; `setup verify`'s
`first-run` check, which reads Claude Code's record for this folder, covers them instead. The pane's shell is pinned (Windows PowerShell with
no profile; a login bash), so the launch line and the prompt check meet the shell they were written for. The launcher
scrubs `CLAUDE*` variables in the pane first, because a pane inherits the multiplexer server's environment. On Linux
the tmux server lives in the host service's control group, so the unit sets `KillMode=process`: stopping, restarting or
reinstalling the service ends the host alone, never her session. On Windows, `schtasks /End` ends only the task's own process
(`wscript.exe`); the host's node and the psmux server it started run on (tested with a throwaway task), so her
session survives an uninstall or reinstall there too, and uninstall stops the host by the pid in its heartbeat.

**One platform module.** Everything that differs between Windows and Linux (the multiplexer, the pane's shell line and
prompt, the process table and start times, tree kills, per-user folders) sits behind `ops/platform.mjs`, so the host,
launcher and watchdog name no OS.

## Consequences

- Nova stays up without the owner watching: crashes are relaunched, hangs and lost Telegram links are told, and the
  schedule survives every restart.
- An edit to `crons.json` is live within a minute; no session registration is needed, and the `cron-guard` hook stops
  a recurring in-session cron from running a manifest job twice.
- The host holds the Telegram bot token only to send its own fixed messages; it never reads or answers the owner's.
- An optional off-machine dead-man ping (Healthchecks.io) covers the case the host cannot: the whole machine down.
- On Linux the host runs without a login only with lingering on (`loginctl enable-linger`); under WSL it runs while the
  distribution runs. On Windows the task runs at the owner's logon.
- The service's state is read in a form that does not change with the display language (Task Scheduler's
  `Get-ScheduledTask` State on Windows, `systemctl show` on Linux), and `setup verify` checks the node the service
  names still exists, since a Node upgrade can move it.
- The host trusts nothing the session can write as it stands: times are clamped, and an alert counts as told only when
  the host's own log says it was queued. Forging that log takes a host restart, which leaves its own line.
