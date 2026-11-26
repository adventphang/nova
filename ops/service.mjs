#!/usr/bin/env node
// service.mjs: installs the host (ops/clock/host.mjs) as a per-user service that starts it at logon (or boot) and
// again when it dies. Windows: a Task Scheduler task \Nova\<name>. Linux: a systemd user service <name>.service.
//
// Usage:
//   node ops/service.mjs print     [--name <id>] [--dry]   the definition it would install, as JSON; changes nothing
//   node ops/service.mjs install   [--name <id>] [--dry]   install (or replace) and start
//   node ops/service.mjs uninstall [--name <id>]           stop and remove (the host process is stopped too)
//   node ops/service.mjs status    [--name <id>]           { installed, running, state, lastResult, node } as JSON
// --name defaults to nova-host (letters, digits and hyphens). --dry makes the service run `host.mjs --dry`, which ticks
// but never launches, types, sends or pings: for a test install. Output: one JSON line; exit 0 ok, 1 refused or
// failed, 2 usage.
//
// Windows. The task runs as the current user, at logon, without elevation (InteractiveToken, LeastPrivilege), so
// schtasks needs no administrator. Two triggers: the user's logon (after a minute), and a time trigger from the
// moment of installing that repeats every five minutes for ever. New runs are ignored while one is still running, so
// while the host lives nothing happens, and within five minutes of its death a new one starts. (A logon trigger's own
// repetition runs only after a logon that follows the registration, so the repeat sits on the time trigger.) The
// action is System32's wscript.exe running ops/clock/host-hidden.js, which starts node with no window and exits with
// the host's exit code; node is named by its full path, because Task Scheduler finds a bare name only on the system
// PATH. The task runs in the user's logon environment, whose PATH is the user's own (where the Bun, psmux and Claude
// Code installers put themselves). The definition goes to schtasks as XML, in UTF-16 with a BOM, as it requires.
//
// Status on Windows comes from Task Scheduler's PowerShell module (Get-ScheduledTask, Get-ScheduledTaskInfo), whose
// State names stay the same in every display language; schtasks is used only to create, run, end and delete. Status
// names the node the service runs (node), so `setup verify` can tell when it has since been removed or moved.
//
// Linux. A unit in ~/.config/systemd/user/ (or $XDG_CONFIG_HOME/systemd/user/) runs the absolute node on host.mjs,
// Restart=always after 60 seconds. KillMode=process: stopping or restarting the service ends the host alone, never
// the tmux server it started (which lives in the service's control group), so a host restart, a reinstall or an
// uninstall leaves Nova's session running. A user service starts with a minimal PATH, so the unit carries one: the folders of
// node, claude, tmux, git and bun as found now, then ~/.bun/bin and ~/.local/bin, then the installing shell's PATH.
// `install` reports whether lingering is on (`loginctl show-user <user> -p Linger`): without it the host runs only
// while the owner is logged in (`loginctl enable-linger "$USER"` turns it on). Under WSL the host runs while the
// distribution runs.
//
// Uninstall stops the host: the service manager stops it (systemctl stop; schtasks /End), and on Windows a host still
// running afterwards is ended by the pid in its own heartbeat (state/host/host.json), only once the process table
// shows that pid is node and started no later than the heartbeat says, so a reused pid is never touched.
// schtasks /End ends only the task's own process (wscript.exe): the host's node and the psmux server it started run
// on, which is why the heartbeat pid is needed, and why Nova's session survives an uninstall or reinstall, as on Linux.
//
// Exports (for tests; all pure): windowsXml(opts), systemdUnit(opts), unitPath(opts), servicePath(opts), parseArgs(argv),
// nodeFromTaskArgs(args), nodeFromUnit(text).
//
// Node built-ins only, plus ops/platform.mjs. British English in prose; American English in identifiers.

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync, mkdtempSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { homedir, tmpdir, userInfo } from 'node:os';
import { fileURLToPath } from 'node:url';
import * as platform from './platform.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..');
const NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const COMMANDS = new Set(['print', 'install', 'uninstall', 'status']);

export function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  if (!COMMANDS.has(cmd)) throw Object.assign(new Error('usage: node ops/service.mjs print|install|uninstall|status [--name <id>] [--dry]'), { usage: true });
  const out = { cmd, name: 'nova-host', dry: false };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--name') out.name = rest[++i];
    else if (a === '--dry') out.dry = true;
    else throw Object.assign(new Error(`unknown argument ${a}`), { usage: true });
  }
  if (typeof out.name !== 'string' || !NAME.test(out.name)) throw Object.assign(new Error('--name takes letters, digits and hyphens'), { usage: true });
  if (out.dry && (cmd === 'uninstall' || cmd === 'status')) throw Object.assign(new Error('--dry is for print and install'), { usage: true });
  return out;
}

// ---------------------------------------------------------------------------
// Windows: the task's XML
// ---------------------------------------------------------------------------

const xmlEscape = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const pad = (n) => String(n).padStart(2, '0');
const localStamp = (ms) => { const d = new Date(ms); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`; };
const winPath = (p) => String(p).replace(/\//g, '\\');

// opts: { name, repo, node, user, dry, now }. user is DOMAIN\name.
export function windowsXml({ name, repo, node, user, dry = false, now = Date.now() }) {
  const hidden = winPath(join(repo, 'ops', 'clock', 'host-hidden.js'));
  const hostScript = winPath(join(repo, 'ops', 'clock', 'host.mjs'));
  const args = `//B //NoLogo "${hidden}" "${winPath(node)}" "${hostScript}"${dry ? ' --dry' : ''}`;
  const desc = `Starts Nova's host (ops/clock/host.mjs${dry ? ' --dry' : ''}) at logon, and again within five minutes if it stops. Installed by ops/service.mjs as ${name}.`;
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <Description>${xmlEscape(desc)}</Description>
  </RegistrationInfo>
  <Triggers>
    <LogonTrigger>
      <Enabled>true</Enabled>
      <UserId>${xmlEscape(user)}</UserId>
      <Delay>PT1M</Delay>
    </LogonTrigger>
    <TimeTrigger>
      <Repetition>
        <Interval>PT5M</Interval>
        <StopAtDurationEnd>false</StopAtDurationEnd>
      </Repetition>
      <StartBoundary>${localStamp(now)}</StartBoundary>
      <Enabled>true</Enabled>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>${xmlEscape(user)}</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>LeastPrivilege</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>
    <IdleSettings>
      <StopOnIdleEnd>false</StopOnIdleEnd>
      <RestartOnIdle>false</RestartOnIdle>
    </IdleSettings>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <Hidden>false</Hidden>
    <RunOnlyIfIdle>false</RunOnlyIfIdle>
    <WakeToRun>false</WakeToRun>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <Priority>7</Priority>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>3</Count>
    </RestartOnFailure>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>%SystemRoot%\\System32\\wscript.exe</Command>
      <Arguments>${xmlEscape(args)}</Arguments>
      <WorkingDirectory>${xmlEscape(winPath(repo))}</WorkingDirectory>
    </Exec>
  </Actions>
</Task>
`;
}

const taskName = (name) => `\\Nova\\${name}`;

function schtasks(args, timeout = 30000) {
  const r = spawnSync('schtasks', args, { encoding: 'utf8', windowsHide: true, timeout });
  return { status: r.status === null ? -1 : r.status, out: `${r.stdout || ''}`, err: `${r.stderr || ''}`.trim() };
}

// The task as Task Scheduler's own PowerShell module reports it: State is an enumeration whose names do not change
// with the display language (schtasks' table headers and values do), LastTaskResult a number, and the first
// action's arguments, which name the node the task runs. Null when the task is not there or cannot be read.
function windowsTask(name) {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$t = Get-ScheduledTask -TaskPath '\\Nova\\' -TaskName '${name}'`,
    '$i = $t | Get-ScheduledTaskInfo',
    "$run = $null; if ($i.LastRunTime -and $i.LastRunTime.Year -gt 1999) { $run = $i.LastRunTime.ToString('o') }",
    '[pscustomobject]@{ state = [string]$t.State; lastResult = [int64]$i.LastTaskResult; lastRun = $run; args = [string]@($t.Actions)[0].Arguments } | ConvertTo-Json -Compress',
  ].join('\n');
  const r = spawnSync('powershell', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  if (r.status !== 0) return null;
  try { return JSON.parse(`${r.stdout || ''}`.trim()); } catch { return null; }
}

// The node a task's arguments name: the second quoted path (after host-hidden.js), as windowsXml() writes it.
export function nodeFromTaskArgs(args) {
  const q = [...String(args || '').matchAll(/"([^"]*)"/g)].map((m) => m[1]);
  return q.length >= 2 ? q[1] : null;
}

// One CSV row of `schtasks /Query /FO CSV /V`, as { header: value }.
function csvRecord(text) {
  const rows = text.split(/\r?\n/).filter((l) => l.trim());
  const cells = (line) => {
    const out = [];
    let cur = '';
    let q = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (q) { if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (c === '"') q = false; else cur += c; }
      else if (c === '"') q = true;
      else if (c === ',') { out.push(cur); cur = ''; }
      else cur += c;
    }
    out.push(cur);
    return out;
  };
  if (rows.length < 2) return null;
  const h = cells(rows[0]);
  const v = cells(rows[1]);
  return Object.fromEntries(h.map((k, i) => [k, v[i]]));
}

function windowsUser() {
  const u = process.env.USERNAME || userInfo().username;
  const d = process.env.USERDOMAIN;
  return d ? `${d}\\${u}` : u;
}

function windowsStatus(name) {
  if (schtasks(['/Query', '/TN', taskName(name)]).status !== 0) return { installed: false, running: false, lastResult: null, node: null };
  const t = windowsTask(name);
  if (!t) return { installed: true, running: false, state: null, lastResult: null, node: null };
  const st = typeof t.state === 'string' ? t.state : null;
  return { installed: true, running: st === 'Running', state: st, lastResult: Number.isFinite(t.lastResult) ? t.lastResult : null,
    lastRun: t.lastRun || null, node: nodeFromTaskArgs(t.args) };
}

function windowsInstall(def) {
  const dir = mkdtempSync(join(tmpdir(), 'nova-service-'));
  const file = join(dir, 'task.xml');
  try {
    // UTF-16 little-endian with a byte-order mark: schtasks /XML reads nothing else reliably.
    writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(def.xml, 'utf16le')]));
    const c = schtasks(['/Create', '/TN', def.task, '/XML', file, '/F']);
    if (c.status !== 0) return { ok: false, problem: `schtasks /Create failed (${c.status}): ${c.err.slice(0, 200)}` };
  } finally { try { rmSync(dir, { recursive: true, force: true }); } catch { /* left in the temp folder */ } }
  const r = schtasks(['/Run', '/TN', def.task]);
  if (r.status !== 0) return { ok: false, problem: `schtasks /Run failed (${r.status}): ${r.err.slice(0, 200)}` };
  return { ok: true };
}

// The host process this checkout's heartbeat names, when the process table shows it is that node and no other.
function heartbeatHost() {
  let beat;
  try { beat = JSON.parse(readFileSync(join(REPO, 'state', 'host', 'host.json'), 'utf8')); } catch { return null; }
  const pid = Number(beat && beat.pid);
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || !platform.processAlive(pid)) return null;
  const chain = platform.processChain(pid, { depth: 1, timeoutMs: 15000 });
  const row = chain && chain[0];
  if (!row || Number(row.pid) !== pid || !/^node(\.exe)?$/i.test(row.name)) return null;
  if (!Number.isFinite(row.startMs) || !Number.isFinite(beat.startedAt) || row.startMs > beat.startedAt + 5000) return null;
  return pid;
}

function windowsUninstall(name) {
  const installed = schtasks(['/Query', '/TN', taskName(name)]).status === 0;
  if (installed) {
    schtasks(['/End', '/TN', taskName(name)]);
    const d = schtasks(['/Delete', '/TN', taskName(name), '/F']);
    if (d.status !== 0) return { ok: false, problem: `schtasks /Delete failed (${d.status}): ${d.err.slice(0, 200)}` };
  }
  let stopped = null;
  const pid = heartbeatHost();
  if (pid) {
    try { process.kill(pid); stopped = pid; } catch { /* already gone */ }
  }
  return { ok: true, removed: installed, ...(stopped ? { stoppedPid: stopped } : {}) };
}

// ---------------------------------------------------------------------------
// Linux: the systemd user unit (POSIX paths throughout, so the definition reads the same printed on any OS)
// ---------------------------------------------------------------------------

export function unitPath({ name, env = process.env, home = homedir() }) {
  const base = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.startsWith('/') ? env.XDG_CONFIG_HOME : posix.join(home, '.config');
  return posix.join(base, 'systemd', 'user', `${name}.service`);
}

// The folder of a program on the PATH, or null.
function whichDir(prog, pathValue) {
  for (const d of String(pathValue || '').split(':')) {
    if (d && existsSync(posix.join(d, prog))) return d;
  }
  return null;
}

// The PATH the unit carries: the folders of the tools Nova needs, as found now, then the usual per-user tool
// folders, then the installing shell's own PATH; each once, in that order.
export function servicePath({ pathValue = process.env.PATH || '', node = process.execPath, home = homedir(), found = null } = {}) {
  const dirs = found || ['claude', 'tmux', 'git', 'bun'].map((p) => whichDir(p, pathValue));
  const all = [posix.dirname(node), ...dirs, posix.join(home, '.bun', 'bin'), posix.join(home, '.local', 'bin'), ...String(pathValue).split(':')];
  const seen = new Set();
  return all.filter((d) => d && !seen.has(d) && seen.add(d)).join(':');
}

const unitQuote = (s) => `"${String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`;

// opts: { repo, node, path, dry }.
export function systemdUnit({ repo, node, path, dry = false }) {
  return `[Unit]
Description=Nova host (${repo.replace(/%/g, '%%')})
After=default.target

[Service]
Type=simple
WorkingDirectory=${repo.replace(/%/g, '%%')}
Environment=${unitQuote(`PATH=${path}`)}
ExecStart=${unitQuote(node)} ${unitQuote(posix.join(repo, 'ops', 'clock', 'host.mjs'))}${dry ? ' --dry' : ''}
Restart=always
RestartSec=60
KillMode=process

[Install]
WantedBy=default.target
`;
}

// The node a unit's ExecStart names (its first quoted word, as systemdUnit() writes it), or null.
export function nodeFromUnit(text) {
  const m = /^ExecStart="((?:[^"\\]|\\.)*)"/m.exec(String(text || ''));
  return m ? m[1].replace(/\\(.)/g, '$1').replace(/%%/g, '%') : null;
}

function systemctl(args, timeout = 30000) {
  const r = spawnSync('systemctl', ['--user', ...args], { encoding: 'utf8', timeout });
  return { status: r.status === null ? -1 : r.status, out: `${r.stdout || ''}`, err: `${r.stderr || ''}`.trim() };
}

function linger() {
  const user = process.env.USER || userInfo().username;
  const r = spawnSync('loginctl', ['show-user', user, '-p', 'Linger'], { encoding: 'utf8', timeout: 10000 });
  if (r.status !== 0) return null;
  return /Linger=yes/.test(r.stdout || '');
}

function linuxStatus(name) {
  const r = systemctl(['show', `${name}.service`, '-p', 'LoadState', '-p', 'ActiveState', '-p', 'SubState', '-p', 'Result', '-p', 'ExecMainStatus']);
  const kv = Object.fromEntries(String(r.out).split('\n').filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  const installed = existsSync(unitPath({ name })) && kv.LoadState === 'loaded';
  let node = null;
  try { node = nodeFromUnit(readFileSync(unitPath({ name }), 'utf8')); } catch { /* not installed */ }
  return { installed, running: kv.ActiveState === 'active', state: kv.SubState || null, lastResult: kv.ExecMainStatus === undefined ? null : Number(kv.ExecMainStatus), result: kv.Result || null, node };
}

function linuxInstall(def) {
  mkdirSync(dirname(def.unit), { recursive: true });
  writeFileSync(def.unit, def.text);
  for (const args of [['daemon-reload'], ['enable', `${def.name}.service`], ['restart', `${def.name}.service`]]) {
    const r = systemctl(args);
    if (r.status !== 0) return { ok: false, problem: `systemctl --user ${args.join(' ')} failed (${r.status}): ${r.err.slice(0, 200)}` };
  }
  return { ok: true, linger: linger() };
}

function linuxUninstall(name) {
  const unit = unitPath({ name });
  const installed = existsSync(unit);
  if (installed) {
    systemctl(['disable', '--now', `${name}.service`]);
    try { unlinkSync(unit); } catch (e) { return { ok: false, problem: `could not remove ${unit}: ${e.code}` }; }
    systemctl(['daemon-reload']);
    systemctl(['reset-failed', `${name}.service`]);
  }
  return { ok: true, removed: installed };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function definition(args) {
  const node = process.execPath;
  if (platform.OS === 'win32') {
    const user = windowsUser();
    return { os: 'win32', name: args.name, task: taskName(args.name), dry: args.dry, user, node, xml: windowsXml({ name: args.name, repo: REPO, node, user, dry: args.dry }) };
  }
  const path = servicePath({ node });
  const unit = unitPath({ name: args.name });
  return { os: 'linux', name: args.name, unit, dry: args.dry, node, path, text: systemdUnit({ repo: REPO, node, path, dry: args.dry }) };
}

function main() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); } catch (e) {
    process.stdout.write(`${JSON.stringify({ outcome: 'refused', problems: [e.message] })}\n`);
    return e.usage ? 2 : 1;
  }
  const out = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);
  try { platform.assertSupported(); } catch (e) { out({ outcome: 'refused', problems: [e.message] }); return 1; }
  const win = platform.OS === 'win32';
  if (args.cmd === 'print') { out({ outcome: 'print', ...definition(args) }); return 0; }
  if (args.cmd === 'status') { out({ outcome: 'status', name: args.name, ...(win ? windowsStatus(args.name) : linuxStatus(args.name)) }); return 0; }
  if (args.cmd === 'install') {
    const def = definition(args);
    const r = win ? windowsInstall(def) : linuxInstall(def);
    if (!r.ok) { out({ outcome: 'failed', name: args.name, problems: [r.problem] }); return 1; }
    const st = win ? windowsStatus(args.name) : linuxStatus(args.name);
    out({ outcome: 'installed', name: args.name, dry: args.dry, installed: st.installed, running: st.running,
      ...(win ? { task: def.task } : { unit: def.unit, linger: r.linger }) });
    return 0;
  }
  const r = win ? windowsUninstall(args.name) : linuxUninstall(args.name);
  if (!r.ok) { out({ outcome: 'failed', name: args.name, problems: [r.problem] }); return 1; }
  out({ outcome: 'uninstalled', name: args.name, ...r, ok: undefined });
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main());
