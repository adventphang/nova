#!/usr/bin/env node
// launcher.mjs: brings Nova up in a terminal multiplexer session (ops/platform.mjs names the multiplexer for the OS).
//
// One run creates the session `nova` in the repo and types one line into the pane's shell: a scrub of every CLAUDE*
// variable (a pane takes the multiplexer server's environment, not the launcher's), the launch command from
// ops/launcher.json with NOVA_LIVE=1 (this session alone is Nova: ops/clock/live.mjs) and TELEGRAM_STATE_DIR (her
// token and allowlist, state/telegram/) set for it, plus `--remote-control <her name>` when the config's
// remoteControl is on, then `exit`, so the pane ends when Claude Code does and the pane's dead flag tells the truth. It
// answers only the start-up dialogs on that file's allowlist, waits for the session to come up idle, and types the
// wake line, which leads `[nova-internal:launcher]` and so is never the owner to the turn classifier. Boot runs as it
// does for any fresh session: the launcher never continues or resumes a transcript and never writes a handover.
//
// It never answers blind. Any screen it does not know (unchanged for stableSec and over STABLE_LOOKS looks, so a busy
// machine whose looks are slow does not count a loading screen as stuck), a dialog that differs from its allowlist
// entry in one phrase, a dialog whose confirm option is not the highlighted one, a dialog still showing after its one
// answer, or any option list or confirm hint on screen when the wake line is due (even with the session registered
// idle), stops the launch: nothing more is typed or pressed, the session is left as it is for the owner (the attach
// hint is in the result), and an alert record with a fixed reason code goes to the host's alert queue. Claude Code's
// own first-run prompts (the config's firstRun list: trust this folder, allow external imports) stop it at once with
// reason first-run-prompt: they are the owner's to answer, by opening Claude Code in this folder once.
//
// Idempotent. It does nothing when a `nova` session is up with an interactive Claude Code session registered live in
// the repo (a session whose stamp says it is not the launcher's, such as the installer, never counts), or when that pane is still showing something other than its shell prompt (a stopped launch waiting for
// the owner, or a session the registry does not show); nor when a session is registered live in the repo outside the
// multiplexer (the owner started one by hand: a second session would knock the first off Telegram). A dead pane, or a
// pane back at its shell prompt with no live session registered, is cleared and replaced. Two runs never overlap: a
// lock file in the state folder holds the second off, until it is lockStaleSec old or dated more than a minute ahead.
// Just before it creates the session, it ends a Telegram poller left by a session that died hard, when the config's
// stalePoller is on and every check in "A stale Telegram poller" below holds, so the new session does not come up to
// 409 Conflict. A poller that will not end is alerted, and the launch goes on.
//
// What the launcher types into a pane, and when: the one launch line, into the pane's shell before Claude Code
// starts; then the wake line, once, after the session is registered idle and a fresh look at the pane shows no option
// list or confirm hint (and the config's readyText, when it sets one). The wake text and its Enter go as two
// keystrokes, and the Enter waits until the input row reads exactly the wake text: an Enter sent while a starting
// session is still taking the text in arrives as part of it, as a pasted newline, and the wake sits unsent. Every look
// in that wait checks for a dialog too, so a screen drawn in the gap never takes the Enter. If the row still reads
// exactly the wake text a while after the Enter, with no dialog showing, the Enter is pressed once more, never again.
// Dialogs get named keys only. The wake line is checked against the turn classifier (state/hooks/memory-turns.mjs)
// before anything is created, and refused if any record shape would take it for the owner.
//
// Usage:
//   node ops/launcher.mjs                 launch Nova (the host runs this)
//   node ops/launcher.mjs --dry-run       the whole flow against a scratch session `nova-dryrun`, with a stand-in
//                                         (ops/launcher-stub.mjs) in place of Claude Code, then the scratch session
//                                         is killed; --keep leaves it for a look, --session nova-dryrun-<x> renames it
//   --config <file>                       another config: with --dry-run, or when NOVA_LAUNCHER_MUX names a .mjs
//                                         stand-in (tests); a live run against the real multiplexer takes only
//                                         ops/launcher.json
// Output: one JSON line {outcome, ...}. Exit 0 launched, nothing to do, or dry run passed; 2 stopped (an alert was
// queued) or dry run failed; 1 refused (bad config or arguments; nothing was created).
//
// Files (state folder, default state/host/, gitignored; NOVA_LAUNCHER_STATE overrides):
//   log.jsonl            one line per event {t, source:'launcher', event, ...}: the host log
//   alerts.jsonl         one line per stop, or per stale poller that would not end, {t, source:'launcher', reason,
//                        session}; the host sends each with a fixed template, so no pane text ever reaches an alert
//   launcher-pane.txt    the last pane text at a stop, for the owner
//   launcher.lock        held for one run
// Overrides for tests: NOVA_LAUNCHER_MUX (the multiplexer, or a .mjs stand-in run with node),
// NOVA_LAUNCHER_SESSIONS_DIR (Claude Code's session registry, default ~/.claude/sessions; its .json entries only,
// never the .key files), and, only with a multiplexer stand-in, NOVA_LAUNCHER_PROCS (a .mjs process-table stand-in;
// with a multiplexer stand-in and none, the stale poller step never runs) and NOVA_LAUNCHER_TELEGRAM_DIR (the folder
// holding bot.pid; required with NOVA_LAUNCHER_PROCS, so a test never reads the live one).
//
// Node built-ins only. British English in prose and logs; American English in identifiers.

import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync, appendFileSync, mkdirSync, mkdtempSync, openSync, closeSync,
  statSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inputRow } from './clock/restart.mjs';
import { novaEntries, stampDirFor } from './clock/live.mjs';
import * as platform from './platform.mjs';
import { readConfig } from '../state/hooks/nova-config.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..');
const { classifyRecord } = await import(pathToFileURL(join(REPO, 'state', 'hooks', 'memory-turns.mjs')).href);

const WAKE_LEAD = '[nova-internal:launcher]';
const DRY_RUN_SESSION = /^nova-dryrun(?:-[a-z0-9]+)?$/;
// Flags that would carry an old transcript into the new session, so boot would not run fresh.
const RESUME_FLAGS = new Set(['--continue', '-c', '--resume', '-r', '--fork-session', '--from-pr']);
const REASONS = new Set(['unknown-screen', 'first-run-prompt', 'dialog-mismatch', 'dialog-not-selected', 'dialog-persisted',
  'exited-during-start', 'start-timeout', 'wake-unconfirmed', 'mux-failed', 'stale-poller-survived']);

// Signs that a screen is asking for an answer: a highlighted numbered option, or a confirm or cancel hint. An option
// row lives on one line, so its gaps are [ \t], never \s: across lines, a wrapped "-0." over a numbered row of other
// text would read as an option.
const ASKING = [/^[ \t]*[^\w\s][ \t]*\d+\.[ \t]+\S/m, /\b(?:Enter to (?:confirm|select|continue)|Esc to (?:cancel|exit|go back))\b/i, /\(y\/n\)/i];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Date.now();
const { normDir } = platform;

// ---------------------------------------------------------------------------
// Arguments and config
// ---------------------------------------------------------------------------

const SHIPPED_CONFIG = join(HERE, 'launcher.json');
// The dialog ops/launcher-stub.mjs draws, as a dry run answers it when the config's allowlist has none of its kind.
const STUB_DIALOG = Object.freeze({ id: 'stub-dev-channels', title: 'WARNING: Loading development channels',
  require: ['I am using this for local development', 'Channels:'], channels: ['none'],
  selected: '^\\s*[^\\w\\s]\\s*1\\.\\s+I am using this for local development', keys: ['Enter'], settleSec: 6 });
const standIn = () => /\.mjs$/i.test(process.env.NOVA_LAUNCHER_MUX || '');

function parseArgs(argv) {
  const out = { dryRun: false, keep: false, config: SHIPPED_CONFIG, session: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--keep') out.keep = true;
    else if (a === '--config') out.config = argv[++i];
    else if (a === '--session') out.session = argv[++i];
    else throw new Error(`unknown argument ${a}`);
  }
  if (out.session !== null && !out.dryRun) throw new Error('--session is for --dry-run only');
  if (out.keep && !out.dryRun) throw new Error('--keep is for --dry-run only');
  if (resolve(out.config) !== resolve(SHIPPED_CONFIG) && !out.dryRun && !standIn()) {
    throw new Error('a live run takes only ops/launcher.json; --config is for --dry-run or a multiplexer stand-in');
  }
  for (const k of ['NOVA_LAUNCHER_PROCS', 'NOVA_LAUNCHER_TELEGRAM_DIR']) {
    if (process.env[k] && !standIn()) throw new Error(`${k} is for a multiplexer stand-in only`);
  }
  if (process.env.NOVA_LAUNCHER_PROCS && !/\.mjs$/i.test(process.env.NOVA_LAUNCHER_PROCS)) throw new Error('NOVA_LAUNCHER_PROCS names a .mjs stand-in');
  if (process.env.NOVA_LAUNCHER_PROCS && !process.env.NOVA_LAUNCHER_TELEGRAM_DIR) throw new Error('NOVA_LAUNCHER_PROCS needs NOVA_LAUNCHER_TELEGRAM_DIR');
  return out;
}

// Every record shape a typed or sent wake line could take; none may be the owner's.
function wakeProblem(line) {
  if (typeof line !== 'string' || !line.startsWith(WAKE_LEAD)) return `the wake line must lead with ${WAKE_LEAD}`;
  if (line.length > 300 || /[\u0000-\u001f\u007f]/.test(line)) return 'the wake line must be one short line';
  const shapes = [
    { type: 'user', message: { role: 'user', content: line }, origin: { kind: 'human' }, promptSource: 'typed' },
    { type: 'user', message: { role: 'user', content: line }, origin: { kind: 'human' } },
    { type: 'user', message: { role: 'user', content: line } },
    { type: 'attachment', attachment: { type: 'queued_command', prompt: line, origin: { kind: 'human' } } },
  ];
  for (const rec of shapes) {
    const t = classifyRecord(rec);
    if (t && t.authenticated) return 'the turn classifier would take the wake line for the owner';
  }
  return null;
}

function loadConfig(path, args) {
  const c = JSON.parse(readFileSync(path, 'utf8'));
  const problems = [];
  if (!Array.isArray(c.command) || !c.command.length || !c.command.every((s) => typeof s === 'string' && s)) problems.push('command must be a list of words');
  else if (c.command.some((s) => RESUME_FLAGS.has(s) || s.startsWith('--resume=') || s.startsWith('--continue='))) problems.push('the launch must be a fresh session: no --continue or --resume');
  if (typeof c.session !== 'string' || !/^[a-z0-9-]+$/.test(c.session)) problems.push('session must be a plain name');
  const wp = wakeProblem(c.wakeLine);
  if (wp) problems.push(wp);
  if (!Array.isArray(c.dialogs)) problems.push('dialogs must be a list');
  else for (const d of c.dialogs) {
    if (!d || typeof d.id !== 'string' || typeof d.title !== 'string' || !d.title || typeof d.selected !== 'string'
      || !Array.isArray(d.require) || !Array.isArray(d.keys) || !d.keys.length || !d.keys.every((k) => /^[A-Za-z0-9-]+$/.test(k))) {
      problems.push(`dialog ${d && d.id} is incomplete`);
    }
  }
  if (c.firstRun !== undefined && (!Array.isArray(c.firstRun) || !c.firstRun.every((f) => f && typeof f.id === 'string'
    && Array.isArray(f.require) && f.require.length && f.require.every((t) => typeof t === 'string' && t.trim())))) problems.push('firstRun must be a list of {id, require}');
  if (c.remoteControl !== undefined && typeof c.remoteControl !== 'boolean') problems.push('remoteControl must be true or false');
  if (c.readyText !== undefined && (typeof c.readyText !== 'string' || !c.readyText)) problems.push('readyText must be text when set');
  let stalePoller;
  if (c.stalePoller !== undefined) {
    const sp = c.stalePoller;
    const word = (w) => typeof w === 'string' && /^[A-Za-z0-9._-]+$/.test(w);
    const name = sp && platform.processName('bun', sp.processName);
    const wrappers = sp && platform.perOs(sp.wrapperNames);
    if (!sp || typeof sp.enabled !== 'boolean' || !word(name) || !word(sp.commandLineIncludes)
      || !wrappers.length || !wrappers.every(word)) problems.push('stalePoller is incomplete');
    else if (typeof sp.waitSec !== 'number' || !(sp.waitSec > 0) || sp.waitSec > 60) problems.push('stalePoller.waitSec must be a number of seconds, up to 60');
    else stalePoller = { ...sp, processName: name, wrapperNames: wrappers };
  }
  for (const k of ['pollMs', 'startTimeoutSec', 'stableSec', 'wakeConfirmSec', 'lockStaleSec']) {
    if (typeof c[k] !== 'number' || !(c[k] > 0)) problems.push(`${k} must be a positive number`);
  }
  if (problems.length) return { problems };

  const cfg = { ...c, firstRun: c.firstRun || [], stalePoller, repoDir: REPO, env: launchEnv(), dialogs: c.dialogs.map((d) => ({ ...d, selectedRe: new RegExp(d.selected, 'm') })) };
  if (args.dryRun) {
    cfg.session = args.session || 'nova-dryrun';
    if (!DRY_RUN_SESSION.test(cfg.session)) return { problems: ['a dry-run session is named nova-dryrun or nova-dryrun-<x>'] };
    // The stand-in draws a development-channel dialog. A config whose allowlist has no such entry (the shipped one
    // answers no dialog) gets the stand-in's own for the dry run, so the dialog path is exercised either way.
    const own = cfg.dialogs.find((d) => Array.isArray(d.channels));
    if (!own) cfg.dialogs = [...cfg.dialogs, { ...STUB_DIALOG, selectedRe: new RegExp(STUB_DIALOG.selected, 'm') }];
    const channels = own ? own.channels.join(',') : 'none';
    cfg.command = ['node', join(HERE, 'launcher-stub.mjs').replace(/\\/g, '/'), '--channels', channels || 'none'];
  } else if (cfg.command[0] !== 'claude') {
    return { problems: ['a live launch runs claude'] };
  } else if (c.remoteControl) {
    if (cfg.command.some((w) => w === '--remote-control' || w.startsWith('--remote-control='))) return { problems: ['remoteControl adds --remote-control itself; leave it out of command'] };
    cfg.command = [...cfg.command, '--remote-control', remoteName()];
  }
  return { cfg };
}

// The variables the launch command sets for her session, and for no other: NOVA_LIVE marks it as Nova (the stamp hook
// records it; ops/clock/live.mjs), and TELEGRAM_STATE_DIR points the Telegram plugin at her token and allowlist in
// the repo's state folder (state/telegram/), so only this session polls her bot. A child Claude she starts goes through
// ops/child-claude.mjs, which drops both.
function launchEnv() {
  return { NOVA_LIVE: '1', TELEGRAM_STATE_DIR: platform.telegramStateDir({}).replace(/\\/g, '/') };
}

// The name she shows under in the owner's Claude app (Remote Control): her name from config/nova.json, else Nova.
function remoteName() {
  let name = null;
  try { name = readConfig(REPO).assistantName; } catch { /* the default */ }
  return typeof name === 'string' && /^[\p{L}\p{N}][\p{L}\p{N} .'-]{0,39}$/u.test(name) ? name : 'Nova';
}

// ---------------------------------------------------------------------------
// The multiplexer
// ---------------------------------------------------------------------------

function mux(args) {
  const r = platform.muxRun(args);
  return { status: r.status === null ? -1 : r.status, out: (r.stdout || '').replace(/\r\n/g, '\n') };
}

function must(args) {
  const r = mux(args);
  if (r.status !== 0) throw Object.assign(new Error(`${platform.muxBin()} ${args[0]} failed (${r.status})`), { mux: true });
  return r.out;
}

const hasSession = (s) => mux(['has-session', '-t', s]).status === 0;
const paneText = (s) => must(['capture-pane', '-p', '-t', s]);
const sendKey = (s, key) => must(['send-keys', '-t', s, key]);
function sendLine(s, text) { must(['send-keys', '-t', s, '-l', text]); must(['send-keys', '-t', s, 'Enter']); }

function paneDead(s) {
  const r = mux(['list-panes', '-a', '-F', '#{session_name}|#{pane_dead}']);
  if (r.status !== 0) return null;
  const row = r.out.split('\n').find((l) => l.startsWith(`${s}|`));
  return row ? row.split('|')[1].trim() === '1' : null;
}

// ---------------------------------------------------------------------------
// Claude Code's session registry (~/.claude/sessions/<pid>.json; undocumented)
// ---------------------------------------------------------------------------

// Only the entries that may be Nova: one whose stamp says it is not the launcher's session is left out
// (ops/clock/live.mjs).
const novaRegistry = (repoDir) => novaEntries(registryEntries(repoDir), stampDirFor(REPO));

function registryEntries(repoDir) {
  const want = normDir(repoDir);
  const dir = platform.sessionsDir();
  let names = [];
  try { names = readdirSync(dir).filter((f) => /^\d+\.json$/.test(f)); } catch { return []; }
  const out = [];
  for (const f of names) {
    try {
      const j = JSON.parse(readFileSync(join(dir, f), 'utf8'));
      if (j && normDir(j.cwd) === want && (j.kind === undefined || j.kind === 'interactive')) out.push(j);
    } catch { /* a half-written entry is skipped */ }
  }
  return out;
}

// Alive means the pid exists and, where the entry records it, started when the entry says (a pid reused after a
// restart is not Nova). When the start time cannot be read the entry counts as alive: the safe side is to launch
// nothing.
function entryAlive(e) {
  const pid = Number(e.pid);
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (!platform.processAlive(pid)) return false;
  if (typeof e.procStart !== 'string' || !/^\d+$/.test(e.procStart)) return true;
  const chain = platform.processChain(pid, { depth: 1, timeoutMs: 15000 });
  if (chain === null) return true;
  if (!chain.length) return false;
  const m = platform.procStartMatches(e.procStart, chain[0]);
  return m === null ? true : m;
}

// ---------------------------------------------------------------------------
// A stale Telegram poller
// ---------------------------------------------------------------------------
//
// Telegram lets one poller hold a bot token. The plugin records its poller's pid in bot.pid and, at start, ends a stale
// holder only after `ps -p <pid> -o args=` shows it is server.ts. That call can fail (on Windows `ps` is often missing
// from a service's PATH, or lacks -o), so a poller left by a session that died hard would hold the token, and the
// relaunched session would get 409 Conflict until the plugin gives up. The launcher does that clean-up itself, just
// before it creates the session, and only once it has found no live Nova anywhere.
//
// It reads bot.pid and nothing else in the plugin's state folder. It ends that one process only when every check
// holds: the process is alive under the config's processName, its command line holds commandLineIncludes (judged inside
// the probe; command lines never leave it), it started no later than bot.pid was written (else the pid was reused),
// and no live parent above it is anything but a wrapper on the config's wrapperNames list (a parent that started after
// its child is a reused pid, and counts as gone). A poller with a live owner, such as another session's, is left alone.
// After the kill it waits up to waitSec for the poller to go, then logs the outcome. A poller that will not end (or a
// kill the system refuses) is logged and alerted, since the plugin gives up on 409 after about half a minute and the
// session would come up without Telegram; the launch still goes on, because the terminal still works.

const telegramDir = () => process.env.NOVA_LAUNCHER_TELEGRAM_DIR || platform.telegramStateDir({});

// The process and its parents, up to eight rows (platform.processChain). An empty list when the process is gone; null
// when the table cannot be read, or not within timeoutMs.
function processChain(pid, marker, timeoutMs = 30000) {
  const stand = process.env.NOVA_LAUNCHER_PROCS;
  if (!stand) return platform.processChain(pid, { marker, depth: 8, timeoutMs });
  const r = spawnSync(process.execPath, [stand, 'chain', String(pid), marker], { encoding: 'utf8', windowsHide: true, timeout: timeoutMs });
  if (r.status !== 0) return null;
  try {
    const rows = JSON.parse((r.stdout || '').trim() || '[]');
    return Array.isArray(rows) ? rows : rows && typeof rows === 'object' ? [rows] : null;
  } catch { return null; }
}

function endProcess(pid) {
  const stand = process.env.NOVA_LAUNCHER_PROCS;
  if (stand) return spawnSync(process.execPath, [stand, 'kill', String(pid)], { windowsHide: true, timeout: 15000 }).status === 0;
  try { process.kill(pid); return true; } catch { return false; }
}

const rowMs = (row) => (row && Number.isFinite(row.startMs) ? row.startMs : NaN);

// Why the poller bot.pid names must be left alone, or null when it is a stale poller to end.
function keepReason(chain, sp, pidFileMs) {
  const [p, ...parents] = chain;
  const same = (a, b) => (platform.OS === 'win32' ? String(a).toLowerCase() === String(b).toLowerCase() : String(a) === String(b));
  if (!same(p.name, sp.processName) || p.marker !== true) return 'not-poller';
  const startMs = rowMs(p);
  if (!Number.isFinite(startMs) || startMs > pidFileMs + 2000) return 'pid-reused';
  let childMs = startMs;
  for (const q of parents) {
    const qMs = rowMs(q);
    if (Number.isFinite(qMs) && qMs > childMs + 1000) break;
    if (!sp.wrapperNames.some((w) => same(w, q.name))) return 'owned';
    if (Number.isFinite(qMs)) childMs = qMs;
  }
  return null;
}

async function clearStalePoller(cfg, args, rec) {
  const sp = cfg.stalePoller;
  if (!sp || !sp.enabled || args.dryRun) return;
  // Driven by a multiplexer stand-in (tests), the real process table is never read or touched: only a procs stand-in is.
  if (standIn() && !process.env.NOVA_LAUNCHER_PROCS) return;
  const pidFile = join(telegramDir(), 'bot.pid');
  let pid;
  let pidFileMs;
  try {
    pid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10);
    pidFileMs = statSync(pidFile).mtimeMs;
  } catch { return; }
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return;
  const chain = processChain(pid, sp.commandLineIncludes);
  if (chain === null) { rec.log('stale-poller-unread', { pid }); return; }
  if (!chain.length || Number(chain[0].pid) !== pid) return;
  const why = keepReason(chain, sp, pidFileMs);
  if (why) { rec.log('stale-poller-kept', { pid, why }); return; }
  if (endProcess(pid)) {
    // Bounded by time, not by looks: on Windows each look starts a process-table probe, and a slow one must not hold
    // the launch.
    const deadline = now() + sp.waitSec * 1000;
    while (now() < deadline) {
      const after = processChain(pid, sp.commandLineIncludes, Math.max(1000, deadline - now()));
      if (after && (!after.length || after[0].start !== chain[0].start)) { rec.log('stale-poller-ended', { pid }); return; }
      await sleep(250);
    }
  }
  rec.log('stale-poller-survived', { pid });
  rec.alert('stale-poller-survived');
}

// ---------------------------------------------------------------------------
// Logs, alerts, lock
// ---------------------------------------------------------------------------

function stateDir(args) {
  if (process.env.NOVA_LAUNCHER_STATE) return process.env.NOVA_LAUNCHER_STATE;
  if (args.dryRun) return mkdtempSync(join(tmpdir(), 'nova-launcher-dryrun-'));
  return join(REPO, 'state', 'host');
}

function recorder(dir, session) {
  mkdirSync(dir, { recursive: true });
  const line = (file, rec) => appendFileSync(join(dir, file), `${JSON.stringify({ t: new Date().toISOString(), source: 'launcher', ...rec })}\n`);
  return {
    log: (event, extra = {}) => line('log.jsonl', { event, session, ...extra }),
    alert: (reason) => {
      if (!REASONS.has(reason)) throw new Error(`unknown alert reason ${reason}`);
      line('alerts.jsonl', { reason, session });
    },
    pane: (text) => writeFileSync(join(dir, 'launcher-pane.txt'), text),
  };
}

function takeLock(dir, staleSec) {
  const path = join(dir, 'launcher.lock');
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, 'wx');
      writeFileSync(fd, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }));
      closeSync(fd);
      return () => { try { unlinkSync(path); } catch { /* already gone */ } };
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
      try {
        // A lock that says it was taken more than a minute from now is stale too: a clock set forward, or a time
        // written by hand, must not hold every launch off for good.
        const age = now() - statSync(path).mtimeMs;
        if (age < staleSec * 1000 && age > -60 * 1000) return null;
        unlinkSync(path);
      } catch { return null; }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// The start-up watch
// ---------------------------------------------------------------------------

// The pane text with box-drawing borders taken out, so a dialog drawn inside a frame reads line by line.
const unframe = (text) => text.split('\n').map((l) => l.replace(/[─-╿]/g, ' ').replace(/\s+$/, '')).join('\n');

// Whether a screen may take the wake line: nothing on it asks for an answer, and it shows the ready marker when the
// config sets one. Its text is the unframed pane.
function readyScreen(cfg, text) {
  if (asking(cfg, text)) return false;
  return cfg.readyText === undefined || text.includes(cfg.readyText);
}

// Whether a screen asks for an answer: an option list, a confirm hint, or an allowlisted dialog's title. The check
// between the wake text and its Enter uses this alone, since typing may hide a readyText such as a placeholder.
const asking = (cfg, text) => ASKING.some((re) => re.test(text)) || cfg.dialogs.some((d) => text.includes(d.title));

const atShellPrompt = (text) => platform.SHELL_PROMPT.test(unframe(text).trim().split('\n').pop() || '');

// Which of Claude Code's first-run prompts is on screen (trust this folder, allow external imports), or null. Only the
// owner answers one, so it is never on the dialog allowlist; matched with whitespace collapsed, as a wide prompt wraps.
const firstRunShown = (cfg, text) => {
  const flat = text.replace(/s+/g, ' ');
  return cfg.firstRun.find((f) => f.require.every((t) => flat.includes(t.replace(/s+/g, ' ')))) || null;
};

// Which allowlisted dialog is on screen, and whether it may be answered. Null when none is showing.
function judgeDialog(text, d) {
  if (!text.includes(d.title)) return null;
  if (!d.require.every((p) => text.includes(p))) return { dialog: d, verdict: 'dialog-mismatch' };
  if (Array.isArray(d.channels)) {
    const m = /^\s*Channels:\s*(.+?)\s*$/m.exec(text);
    const listed = m ? m[1].split(/[\s,]+/).filter(Boolean).sort() : [];
    if (JSON.stringify(listed) !== JSON.stringify([...d.channels].sort())) return { dialog: d, verdict: 'dialog-mismatch' };
  }
  if (!d.selectedRe.test(text)) return { dialog: d, verdict: 'dialog-not-selected' };
  return { dialog: d, verdict: 'answer' };
}

// How many looks in a row must find a screen unchanged, besides stableSec passing, before it counts as stuck. On a busy
// machine one look can take longer than stableSec, and a screen seen only twice has not been shown to stay put.
const STABLE_LOOKS = 3;

function readyEntry(cfg, launchedAt) {
  return novaRegistry(cfg.repoDir).find((e) => Number(e.startedAt) >= launchedAt - 5000 && e.status === 'idle') || null;
}

async function watchStart(cfg, args, rec, launchedAt) {
  const s = cfg.session;
  const deadline = launchedAt + cfg.startTimeoutSec * 1000;
  const answered = new Map();
  let last = null;
  let lastChange = now();
  let sameLooks = 0;
  while (now() < deadline) {
    await sleep(cfg.pollMs);
    if (!hasSession(s) || paneDead(s) === true) return { stop: 'exited-during-start', text: last || '' };
    const text = paneText(s);
    if (text !== last) { last = text; lastChange = now(); sameLooks = 0; } else sameLooks++;

    const flat = unframe(text);
    if (firstRunShown(cfg, flat)) return { stop: 'first-run-prompt', text };
    const seen = cfg.dialogs.map((d) => judgeDialog(flat, d)).filter(Boolean);
    if (seen.length) {
      const j = seen[0];
      const at = answered.get(j.dialog.id);
      if (at !== undefined) {
        if (now() - at >= (j.dialog.settleSec || 5) * 1000) return { stop: 'dialog-persisted', text };
        continue;
      }
      if (j.verdict !== 'answer') return { stop: j.verdict, text };
      for (const k of j.dialog.keys) sendKey(s, k);
      answered.set(j.dialog.id, now());
      lastChange = now();
      sameLooks = 0;
      rec.log('dialog-answered', { dialog: j.dialog.id, keys: j.dialog.keys });
      continue;
    }

    if (readyScreen(cfg, flat)) {
      if (args.dryRun && text.includes('STUB-READY')) return { ready: true, entry: null };
      const entry = args.dryRun ? null : readyEntry(cfg, launchedAt);
      if (entry) return { ready: true, entry };
    }
    if (now() - lastChange >= cfg.stableSec * 1000 && sameLooks >= STABLE_LOOKS) return { stop: 'unknown-screen', text };
  }
  return { stop: 'start-timeout', text: last || '' };
}

// The wake is taken when the stand-in echoes it (dry run), or when the new session's own registry entry turns busy or
// changes status after the wake was typed. It always looks at least once after the Enter: on a busy machine the typing
// alone can outlast wakeConfirmSec, and a deadline passed unlooked is no evidence the wake was missed. A live run
// waits once a third of wakeConfirmSec (at most WAKE_ENTER_AGAIN_MS) has passed with the wake not taken; if the input
// row then still reads exactly the wake text and no dialog shows, the Enter was lost (taken as a newline), and it is
// pressed once more. A dry run never presses it again: the stand-in echoes, it has no input row.
const WAKE_ENTER_AGAIN_MS = 10000;
async function confirmWake(cfg, args, wakeAt, entry, rec) {
  const deadline = wakeAt + cfg.wakeConfirmSec * 1000;
  const againAt = now() + Math.min(WAKE_ENTER_AGAIN_MS, (cfg.wakeConfirmSec * 1000) / 3);
  let again = !!args.dryRun;
  for (;;) {
    await sleep(cfg.pollMs);
    const taken = args.dryRun
      ? paneText(cfg.session).includes(`ECHO[${cfg.wakeLine.length}]: ${cfg.wakeLine}`)
      : registryEntries(cfg.repoDir).some((e) => e.pid === entry.pid
        && (e.status === 'busy' || Number(e.statusUpdatedAt) >= wakeAt));
    if (taken) return true;
    if (!again && now() >= againAt) {
      again = true;
      const text = paneText(cfg.session);
      if (inputRow(text) === cfg.wakeLine && !asking(cfg, unframe(text))) {
        sendKey(cfg.session, 'Enter');
        rec.log('wake-enter-again');
      }
    }
    if (now() >= deadline) return false;
  }
}

// Whether the input row comes to show exactly the wake text, looking every ECHO_POLL_MS for up to ECHO_WAIT_MS. A dry
// run's stand-in has no input row; its typed text shows on its last line. Any look that finds a dialog ends the wait at
// once. Resolves { ok, text } with the last look.
const ECHO_WAIT_MS = 10000;
const ECHO_POLL_MS = 200;
async function wakeShown(cfg, args) {
  const deadline = now() + ECHO_WAIT_MS;
  for (;;) {
    const text = paneText(cfg.session);
    if (asking(cfg, unframe(text))) return { ok: false, text };
    const rows = text.replace(/\s+$/, '').split('\n');
    if (args.dryRun ? (rows.pop() || '').trim() === cfg.wakeLine : inputRow(text) === cfg.wakeLine) return { ok: true, text };
    if (now() >= deadline) return { ok: false, text };
    await sleep(ECHO_POLL_MS);
  }
}

// ---------------------------------------------------------------------------
// One run
// ---------------------------------------------------------------------------

async function run(args) {
  platform.assertSupported();
  const loaded = loadConfig(args.config, args);
  if (loaded.problems) return { exit: 1, result: { outcome: 'refused', problems: loaded.problems } };
  const cfg = loaded.cfg;
  const dir = stateDir(args);
  const rec = recorder(dir, cfg.session);
  const release = takeLock(dir, cfg.lockStaleSec);
  if (!release) return { exit: 0, result: { outcome: 'launch-in-progress', session: cfg.session } };
  try {
    return await launch(cfg, args, rec, dir);
  } catch (e) {
    if (!e || !e.mux) throw e;
    rec.log('stopped', { reason: 'mux-failed' });
    rec.alert('mux-failed');
    return { exit: 2, result: { outcome: 'stopped', reason: 'mux-failed', session: cfg.session } };
  } finally {
    release();
  }
}

async function launch(cfg, args, rec, dir) {
  const s = cfg.session;
  if (hasSession(s)) {
    if (paneDead(s) === true) {
      must(['kill-session', '-t', s]);
      rec.log('dead-session-cleared');
    } else {
      // The pane's own process is its shell, so a live pane alone does not mean Nova is in it.
      const live = args.dryRun ? null : novaRegistry(cfg.repoDir).find(entryAlive);
      if (live || !atShellPrompt(paneText(s))) {
        rec.log('already-running', { registered: !!live });
        return { exit: 0, result: { outcome: 'already-running', session: s, registered: !!live } };
      }
      must(['kill-session', '-t', s]);
      rec.log('idle-shell-cleared');
    }
  }
  if (!args.dryRun) {
    const live = novaRegistry(cfg.repoDir).find(entryAlive);
    if (live) {
      rec.log('running-elsewhere', { pid: live.pid });
      return { exit: 0, result: { outcome: 'running-elsewhere', session: s, pid: live.pid } };
    }
  }
  await clearStalePoller(cfg, args, rec);

  const [x, y] = Array.isArray(cfg.paneSize) ? cfg.paneSize : [200, 50];
  must(platform.muxNewSessionArgs({ session: s, cwd: cfg.repoDir, cols: x, rows: y }));
  for (const a of platform.muxAfterCreate(s)) must(a);
  const launchedAt = now();
  await sleep(Math.min(800, cfg.pollMs));
  await waitForShell(cfg);
  sendLine(s, platform.launchLine(cfg.command, cfg.env));
  rec.log('launch-sent', { dryRun: args.dryRun, words: cfg.command.length });

  let w = await watchStart(cfg, args, rec, launchedAt);
  if (!w.stop) {
    // A fresh look just before typing: a dialog may have come up since readiness was judged.
    const before = paneText(s);
    if (!readyScreen(cfg, unframe(before))) w = { stop: 'unknown-screen', text: before };
  }
  if (w.stop) return stopped(cfg, rec, w.stop, w.text);

  const wakeAt = now();
  must(['send-keys', '-t', s, '-l', cfg.wakeLine]);
  // Looks between the text and its Enter, until the input row shows the text: an Enter sent before then can arrive as
  // part of the typing and be taken as a pasted newline. A screen drawn in that gap would take the Enter as its
  // answer, so a dialog stops the launch, as does text that never shows. Stopping here leaves the text unsent in the
  // prompt, which is harmless, for the owner to see.
  const shown = await wakeShown(cfg, args);
  if (!shown.ok) return stopped(cfg, rec, 'unknown-screen', shown.text);
  sendKey(s, 'Enter');
  rec.log('wake-sent');
  if (!(await confirmWake(cfg, args, wakeAt, w.entry, rec))) {
    rec.pane(paneText(s));
    rec.log('stopped', { reason: 'wake-unconfirmed' });
    rec.alert('wake-unconfirmed');
    return { exit: 2, result: { outcome: 'stopped', reason: 'wake-unconfirmed', session: s, attach: platform.attachHint(s) } };
  }
  rec.log('launched', { seconds: Math.round((now() - launchedAt) / 1000) });
  if (!args.dryRun) return { exit: 0, result: { outcome: 'launched', session: s } };

  // Dry run: the stand-in reports which CLAUDE* names its environment still held after the scrub.
  const final = paneText(s);
  const m = /ENV-CLAUDE-NAMES: (\d+)/.exec(final);
  const scrubbed = !!m && m[1] === '0';
  if (!args.keep) must(['kill-session', '-t', s]);
  rec.log(scrubbed ? 'dry-run-passed' : 'dry-run-failed', { scrubbed });
  return { exit: scrubbed ? 0 : 2, result: { outcome: scrubbed ? 'dry-run-passed' : 'dry-run-failed', session: s, scrubbed, kept: args.keep, state: dir } };
}

// A login shell can take a moment to draw its first prompt; a line typed before it is still taken, but waiting for the
// prompt (a few seconds at most) keeps the pane's first screen readable. Gives up quietly: the watch judges the rest.
async function waitForShell(cfg) {
  const until = now() + 5000;
  while (now() < until) {
    const r = mux(['capture-pane', '-p', '-t', cfg.session]);
    if (r.status === 0 && atShellPrompt(r.out)) return;
    await sleep(100);
  }
}

function stopped(cfg, rec, why, text) {
  const s = cfg.session;
  // A first-run prompt drawn late (just before the wake text, or between it and its Enter) still reads as one.
  const reason = why === 'unknown-screen' && firstRunShown(cfg, unframe(text || '')) ? 'first-run-prompt' : why;
  rec.pane(text);
  rec.log('stopped', { reason });
  rec.alert(reason);
  return { exit: 2, result: { outcome: 'stopped', reason, session: s, attach: platform.attachHint(s) } };
}

let args;
try { args = parseArgs(process.argv.slice(2)); } catch (e) {
  process.stdout.write(`${JSON.stringify({ outcome: 'refused', problems: [e.message] })}\n`);
  process.exit(1);
}
const { exit, result } = await run(args);
process.stdout.write(`${JSON.stringify(result)}\n`);
process.exit(exit);
