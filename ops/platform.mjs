#!/usr/bin/env node
// platform.mjs: the one place Nova's ops code learns which operating system it runs on.
//
// Everything that differs between Windows (psmux, PowerShell, Task Scheduler) and Linux (tmux, bash, systemd --user,
// /proc) sits behind this module: the terminal multiplexer, the line typed into a fresh pane, the shell prompt, the
// process table, process start times, tree kills and the per-user folders Claude Code and the Telegram plugin use.
// The launcher, the host, the watchdog, the restart handler and test-all call it; none of them names an OS.
//
// Every function is pure or reads only the OS; none writes state. Supported: win32 and linux. Anything else throws
// from assertSupported().
//
// Process rows: { pid, ppid, name, start, startMs, marker }. `start` is the native start time as a digit string
// (win32: FILETIME, 100 ns ticks since 1601 UTC; linux: /proc/<pid>/stat starttime, clock ticks since boot), which
// is what Claude Code records as `procStart` in its session registry on each OS. `startMs` is the same moment in
// epoch milliseconds (NaN when unknown). `marker` is true only for a row named markerName whose command line contains
// the marker; command lines never leave the probe (win32: inside the one PowerShell call; linux: read in-process).
//
// CLI: node ops/platform.mjs info   prints one JSON line { os, mux, slug, transcriptDir, store, handoverPath }.
//
// Node built-ins only, plus state/hooks/nova-config.mjs. British English in prose; American English in identifiers.

import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { projectSlug, transcriptDirFor, memoryStoreFor, mainRepoDir } from '../state/hooks/nova-config.mjs';

export { projectSlug, transcriptDirFor, memoryStoreFor, mainRepoDir };

export const OS = process.platform;
const WIN = OS === 'win32';

export function assertSupported() {
  if (OS !== 'win32' && OS !== 'linux') throw new Error(`Nova runs on Windows or Linux, not ${OS}`);
}

// ---------------------------------------------------------------------------
// The terminal multiplexer: psmux on Windows, tmux on Linux
// ---------------------------------------------------------------------------

export function muxBin(env = process.env) {
  return env.NOVA_LAUNCHER_MUX || (WIN ? 'psmux' : 'tmux');
}

// Runs the multiplexer. A value of NOVA_LAUNCHER_MUX ending .mjs is a test stand-in, run with this node.
export function muxRun(args, { env = process.env, timeoutMs = 15000 } = {}) {
  const bin = muxBin(env);
  const [cmd, argv] = /\.mjs$/i.test(bin) ? [process.execPath, [bin, ...args]] : [bin, args];
  return spawnSync(cmd, argv, { encoding: 'utf8', windowsHide: true, timeout: timeoutMs, env });
}

// The pane's shell, pinned, so the launch line and the prompt check below always meet the shell they were written
// for. Windows: Windows PowerShell, which every Windows 10/11 has, without a profile (a profile can redraw the prompt
// or print text the launcher would read as a screen). Linux: a login bash, so the pane has the PATH a login gives
// (bun, claude, nvm) even when tmux was started by a service.
export const PANE_SHELL = Object.freeze(WIN ? ['powershell', '-NoLogo', '-NoProfile'] : ['bash', '-l']);

export function muxNewSessionArgs({ session, cwd, cols, rows }) {
  return ['new-session', '-d', '-s', session, '-c', cwd, '-x', String(cols), '-y', String(rows), ...PANE_SHELL];
}

export function muxAfterCreate(session) {
  return WIN ? [] : [['set-option', '-t', session, 'remain-on-exit', 'on']];
}

export function attachHint(session) {
  return `${WIN ? 'psmux' : 'tmux'} attach -t ${session}`;
}

// ---------------------------------------------------------------------------
// The line typed into a fresh pane
// ---------------------------------------------------------------------------

// Unsets every CLAUDE* variable in the pane's shell: a pane takes the multiplexer server's environment, not the
// launcher's, and a session started from inside another Claude Code session must not inherit its identity.
export function scrubLine() {
  return WIN
    ? 'Get-ChildItem Env: | Where-Object { $_.Name -like "CLAUDE*" } | ForEach-Object { Remove-Item "Env:$($_.Name)" }'
    : 'for v in $(compgen -e | grep \'^CLAUDE\'); do unset "$v"; done';
}

// One shell command line from a list of words: plain words as they are, anything else quoted for the pane's shell.
export function shellLine(words) {
  if (WIN) {
    const q = (w) => (/^[A-Za-z0-9_@:.\/\\=+,-]+$/.test(w) ? w : `'${w.replace(/'/g, "''")}'`);
    const parts = words.map(q);
    return parts[0].startsWith("'") ? `& ${parts.join(' ')}` : parts.join(' ');
  }
  const q = (w) => (/^[A-Za-z0-9_@:.\/=+,-]+$/.test(w) ? w : `'${w.replace(/'/g, "'\\''")}'`);
  return words.map(q).join(' ');
}

// Variables set for the command (env: { NAME: value }, plain names only). Windows sets them in the pane's shell,
// which ends with the command, so they go no further; Linux puts them before the command.
export function envLine(env = {}) {
  const names = Object.keys(env);
  for (const k of names) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)) throw new Error(`not a variable name: ${k}`);
  if (!names.length) return '';
  if (WIN) return `${names.map((k) => `$env:${k} = '${String(env[k]).replace(/'/g, "''")}'`).join('; ')}; `;
  return `${names.map((k) => `${k}='${String(env[k]).replace(/'/g, "'\\''")}'`).join(' ')} `;
}

// The launch line: scrub, the command with its variables, then exit, so the pane ends when the command does.
export function launchLine(command, env = {}) {
  return `${scrubLine()}; ${envLine(env)}${shellLine(command)}; exit`;
}

// A pane whose last non-empty line matches this is back at its shell: no program is running in it.
// On Windows the pinned shell's own prompt (no profile): `PS <location>>`, one more `>` per nested prompt.
export const SHELL_PROMPT = WIN ? /^PS [^\n]*?>+ ?$/ : /^[^\n]*[$#] ?$/;

// ---------------------------------------------------------------------------
// Processes
// ---------------------------------------------------------------------------

const FILETIME_EPOCH_MS = 11644473600000;
const fileTimeMs = (ft) => (/^\d+$/.test(String(ft || '')) ? Number(BigInt(ft) / 10000n) - FILETIME_EPOCH_MS : NaN);
const WORD = /^[A-Za-z0-9._@\/-]+$/;

let linuxClock = null;
function linuxTimes() {
  if (linuxClock) return linuxClock;
  let btime = NaN;
  try { btime = Number(/^btime (\d+)/m.exec(readFileSync('/proc/stat', 'utf8'))[1]); } catch { /* unknown */ }
  let tck = 100;
  try {
    const r = spawnSync('getconf', ['CLK_TCK'], { encoding: 'utf8', timeout: 5000 });
    const n = Number((r.stdout || '').trim());
    if (r.status === 0 && Number.isInteger(n) && n > 0) tck = n;
  } catch { /* the default */ }
  linuxClock = { btime, tck };
  return linuxClock;
}

// A process's program name on Linux: the base name of its executable, else of its first argument, else the
// comm field of /proc/<pid>/stat. comm alone is not enough: it is the main thread's name, which a runtime may change (node's is "MainThread").
function linuxName(pid, comm) {
  try { return basename(readlinkSync(`/proc/${pid}/exe`)).replace(/ \(deleted\)$/, ''); } catch { /* another user's */ }
  try {
    const argv0 = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')[0];
    if (argv0) return basename(argv0);
  } catch { /* gone */ }
  return comm;
}

// One /proc row, or null when the process is gone or unreadable.
function linuxRow(pid, markerName, marker) {
  let stat;
  try { stat = readFileSync(`/proc/${pid}/stat`, 'utf8'); } catch { return null; }
  const open = stat.indexOf('(');
  const close = stat.lastIndexOf(')');
  if (open < 0 || close < open) return null;
  const name = linuxName(pid, stat.slice(open + 1, close));
  const f = stat.slice(close + 2).split(' ');
  const ppid = Number(f[1]);
  const start = f[19] || '';
  const { btime, tck } = linuxTimes();
  const startMs = /^\d+$/.test(start) && Number.isFinite(btime) ? btime * 1000 + (Number(start) * 1000) / tck : NaN;
  let hit = false;
  if (markerName && marker && name === markerName) {
    try { hit = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').includes(marker); } catch { hit = false; }
  }
  return { pid: Number(pid), ppid: Number.isInteger(ppid) ? ppid : 0, name, start, startMs, marker: hit };
}

function powershell(script, timeoutMs) {
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script],
    { encoding: 'utf8', windowsHide: true, timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024 });
  if (r.status !== 0) return null;
  try {
    const rows = JSON.parse((r.stdout || '').trim() || '[]');
    const list = Array.isArray(rows) ? rows : rows && typeof rows === 'object' ? [rows] : null;
    return list && list.map((p) => ({ pid: Number(p.pid), ppid: Number(p.ppid), name: String(p.name || ''),
      start: String(p.start || ''), startMs: fileTimeMs(p.start), marker: p.marker === true }));
  } catch { return null; }
}

const psRow = (markerExpr) => [
  "  $start = ''; if ($p.CreationDate) { $start = $p.CreationDate.ToFileTimeUtc().ToString() }",
  `  $hit = [bool](${markerExpr})`,
  '  [pscustomobject]@{ pid = [int]$p.ProcessId; ppid = [int]$p.ParentProcessId; name = $p.Name; start = $start; marker = $hit }',
];

// Every process on the machine, or null when the table cannot be read.
export function processTable({ markerName = '', marker = '', timeoutMs = 30000 } = {}) {
  const name = WORD.test(markerName) ? markerName : '';
  const needle = WORD.test(marker) ? marker : '';
  if (WIN) {
    return powershell([
      "$ErrorActionPreference = 'SilentlyContinue'",
      '$rows = @(foreach ($p in Get-CimInstance Win32_Process) {',
      ...psRow(`'${name}' -and '${needle}' -and $p.Name -eq '${name}' -and $p.CommandLine -and $p.CommandLine.Contains('${needle}')`),
      '})',
      'ConvertTo-Json -InputObject $rows -Compress',
    ].join('\n'), timeoutMs);
  }
  let names;
  try { names = readdirSync('/proc').filter((f) => /^\d+$/.test(f)); } catch { return null; }
  return names.map((p) => linuxRow(p, name, needle)).filter(Boolean);
}

// The process and its parents, up to depth rows; marker is judged on the first row only, against its own name.
// [] when the process is gone; null when the table cannot be read.
export function processChain(pid, { marker = '', depth = 8, timeoutMs = 30000 } = {}) {
  const needle = WORD.test(marker) ? marker : '';
  const id = Number(pid);
  if (!Number.isInteger(id) || id <= 0) return [];
  if (WIN) {
    return powershell([
      "$ErrorActionPreference = 'SilentlyContinue'",
      `$rows = @(); $id = ${id}`,
      `for ($i = 0; $i -lt ${Number(depth) || 8} -and $id -gt 0; $i++) {`,
      '  $p = Get-CimInstance Win32_Process -Filter "ProcessId=$id"',
      '  if (-not $p) { break }',
      ...psRow(`$i -eq 0 -and '${needle}' -and $p.CommandLine -and $p.CommandLine.Contains('${needle}')`)
        .map((l) => (l.startsWith('  [pscustomobject]') ? `  $rows += ${l.trim()}` : l)),
      '  $id = [int]$p.ParentProcessId',
      '}',
      'ConvertTo-Json -InputObject $rows -Compress',
    ].join('\n'), timeoutMs);
  }
  const out = [];
  let cur = id;
  for (let i = 0; i < depth && cur > 0; i++) {
    let row = linuxRow(cur, '', '');
    if (!row) break;
    if (i === 0 && needle) {
      try { row = { ...row, marker: readFileSync(`/proc/${cur}/cmdline`, 'utf8').replace(/\0/g, ' ').includes(needle) }; } catch { /* gone */ }
    }
    out.push(row);
    cur = row.ppid;
  }
  return out;
}

// Whether a registry entry's procStart names the process in row: the same start (win32: the same FILETIME second;
// linux: the same starttime ticks). Null when either side is not a digit string, or there is no row.
export function procStartMatches(procStart, row) {
  if (!row) return null;
  const a = String(procStart ?? '');
  const b = String(row.start ?? '');
  if (!/^\d+$/.test(a) || !/^\d+$/.test(b)) return null;
  if (WIN) return BigInt(a) / 10000000n === BigInt(b) / 10000000n;
  return BigInt(a) === BigInt(b);
}

export function processAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return !!e && e.code === 'EPERM'; }
}

// Spawn options that let killTree end a child and everything under it: on Linux the child leads its own process group.
export function spawnOptionsForTree() {
  return { detached: !WIN };
}

// Ends a child process and its descendants. Never call it for a child that has already exited: its pid may be reused.
export function killTree(child) {
  if (!child || !Number.isInteger(child.pid) || child.exitCode !== null || child.signalCode !== null) return false;
  if (WIN) {
    const r = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 15000 });
    return r.status === 0;
  }
  try { process.kill(-child.pid, 'SIGKILL'); return true; } catch {
    try { child.kill('SIGKILL'); return true; } catch { return false; }
  }
}

// A host.json or launcher.json process name: a plain string, or { win32, linux }.
export function processName(kind, cfgValue) {
  if (typeof cfgValue === 'string' && cfgValue) return cfgValue;
  if (cfgValue && typeof cfgValue === 'object' && typeof cfgValue[OS] === 'string' && cfgValue[OS]) return cfgValue[OS];
  const defaults = { bun: WIN ? 'bun.exe' : 'bun', claude: WIN ? 'claude.exe' : 'claude' };
  return defaults[kind] || '';
}

// A per-OS list from a config ({ win32: [...], linux: [...] }), or the list itself.
export function perOs(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object' && Array.isArray(value[OS])) return value[OS];
  return [];
}

// ---------------------------------------------------------------------------
// Per-user folders
// ---------------------------------------------------------------------------

export function handoverPath() {
  return join(tmpdir(), 'nova-session-handoff.md');
}

// Nova's Telegram plugin state folder: the bot token (.env), the access allowlist, bot.pid and the inbox/ folder the
// plugin saves photos and files to. It sits in the repo's gitignored state folder, outside state/secrets/ so she can
// read the inbox (settings deny only .env and access.json), and only the launcher passes it to her session
// (TELEGRAM_STATE_DIR), so every other session in the repo uses the plugin's default folder, which holds no token, and
// never polls her bot.
export function telegramStateDir(env = process.env) {
  return env.TELEGRAM_STATE_DIR || join(mainRepoDir(), 'state', 'telegram');
}

export function sessionsDir(env = process.env) {
  return env.NOVA_LAUNCHER_SESSIONS_DIR || join(homedir(), '.claude', 'sessions');
}

// A folder path as compared across sources: forward slashes, no trailing slash, lower case on Windows only.
export function normDir(p) {
  const s = String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
  return WIN ? s.toLowerCase() : s;
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const cmd = process.argv[2];
  if (cmd !== 'info') {
    process.stdout.write(`${JSON.stringify({ error: 'usage: node ops/platform.mjs info' })}\n`);
    process.exit(2);
  }
  assertSupported();
  const repo = mainRepoDir();
  process.stdout.write(`${JSON.stringify({ os: OS, mux: muxBin(), slug: projectSlug(repo), transcriptDir: transcriptDirFor(repo),
    store: memoryStoreFor(repo), handoverPath: handoverPath() })}\n`);
}
