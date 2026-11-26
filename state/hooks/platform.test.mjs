// platform.test.mjs: the platform module (ops/platform.mjs) on the OS it runs on: quoting, the launch line, the shell
// prompt, the process table and chain, start-time matching, tree kills and the per-user folders.
// Run: node --test state/hooks/platform.test.mjs   (or: node state/hooks/test-all.mjs)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { tmpdir, homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as p from '../../ops/platform.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PLATFORM = join(HERE, '..', '..', 'ops', 'platform.mjs');
const WIN = process.platform === 'win32';

test('the OS is one Nova supports, and the multiplexer is psmux on Windows, tmux on Linux, unless overridden', () => {
  assert.ok(['win32', 'linux'].includes(p.OS));
  p.assertSupported();
  assert.equal(p.muxBin({}), WIN ? 'psmux' : 'tmux');
  assert.equal(p.muxBin({ NOVA_LAUNCHER_MUX: '/x/fake-mux.mjs' }), '/x/fake-mux.mjs');
  assert.equal(p.attachHint('nova'), `${WIN ? 'psmux' : 'tmux'} attach -t nova`);
});

test('a new session is detached, sized, in the repo, in a pinned shell: on Linux a login bash with remain-on-exit, on Windows Windows PowerShell with no profile', () => {
  const args = p.muxNewSessionArgs({ session: 'nova', cwd: '/r', cols: 200, rows: 50 });
  assert.deepEqual(args.slice(0, 10), ['new-session', '-d', '-s', 'nova', '-c', '/r', '-x', '200', '-y', '50']);
  assert.deepEqual(args.slice(10), WIN ? ['powershell', '-NoLogo', '-NoProfile'] : ['bash', '-l']);
  assert.deepEqual(p.muxAfterCreate('nova'), WIN ? [] : [['set-option', '-t', 'nova', 'remain-on-exit', 'on']]);
});

test('shellLine quotes for the pane\'s shell: plain words as they are, the rest single-quoted', () => {
  assert.equal(p.shellLine(['claude', '--channels', 'plugin:telegram@claude-plugins-official']), 'claude --channels plugin:telegram@claude-plugins-official');
  if (WIN) {
    assert.equal(p.shellLine(['node', "it's here"]), "node 'it''s here'");
    assert.equal(p.shellLine(['C:/Program Files/x.exe', 'a']), "& 'C:/Program Files/x.exe' a", 'a quoted command is invoked with &');
  } else {
    assert.equal(p.shellLine(['node', "it's here"]), "node 'it'\\''s here'");
    assert.equal(p.shellLine(['echo', '$HOME; rm -rf ~']), "echo '$HOME; rm -rf ~'", 'nothing is expanded or run');
  }
});

test('the launch line scrubs CLAUDE*, runs the command and ends the shell', () => {
  const line = p.launchLine(['claude', '--channels', 'x']);
  assert.ok(line.startsWith(`${p.scrubLine()}; `));
  assert.ok(line.endsWith('; claude --channels x; exit'));
  assert.match(p.scrubLine(), /CLAUDE/);
});

test('the scrub line really unsets every CLAUDE* variable in the shell it is typed into', { skip: WIN ? 'checked by the dry run in a real psmux pane' : false }, () => {
  const r = spawnSync('bash', ['-c', `${p.scrubLine()}; env | grep -c '^CLAUDE' || true`],
    { encoding: 'utf8', env: { ...process.env, CLAUDE_FOO: '1', CLAUDE_CODE_SESSION_ID: 'x', NOT_CLAUDE: '1' } });
  assert.equal(r.stdout.trim(), '0');
});

test('the launch line sets the given variables for the command alone, quoted for the shell, and refuses a name that is not plain', () => {
  const line = p.launchLine(['claude'], { NOVA_LIVE: '1', TELEGRAM_STATE_DIR: "/r/it's" });
  if (WIN) assert.ok(line.endsWith("; $env:NOVA_LIVE = '1'; $env:TELEGRAM_STATE_DIR = '/r/it''s'; claude; exit"), line);
  else assert.ok(line.endsWith("; NOVA_LIVE='1' TELEGRAM_STATE_DIR='/r/it'\\''s' claude; exit"), line);
  assert.throws(() => p.launchLine(['claude'], { 'A;B': '1' }));
});

test('the variables really reach the command, and nothing in a value is run', { skip: WIN ? 'checked by the dry run in a real psmux pane' : false }, () => {
  const line = p.launchLine(['sh', '-c', 'echo "$NOVA_LIVE|$TELEGRAM_STATE_DIR"'], { NOVA_LIVE: '1', TELEGRAM_STATE_DIR: "/r/it's; rm -rf ~" }).replace(/; exit$/, '');
  const r = spawnSync('bash', ['-c', line], { encoding: 'utf8' });
  assert.equal(r.stdout.trim(), "1|/r/it's; rm -rf ~");
});

test('SHELL_PROMPT knows a shell prompt and not a program\'s screen', () => {
  const yes = WIN ? ['PS C:\\Users\\sam\\nova>', 'PS C:\\Users\\sam\\nova> ', 'PS C:\\Users\\sam\\nova>> ', 'PS Microsoft.PowerShell.Core\\FileSystem::\\\\box\\share> '] : ['sam@box:~/nova$', 'sam@box:~/nova$ ', 'root@box:/# '];
  const no = ['  ? for shortcuts', '│ > │', 'STUB-READY: type lines; "quit" ends'];
  for (const s of yes) assert.ok(p.SHELL_PROMPT.test(s), s);
  for (const s of no) assert.ok(!p.SHELL_PROMPT.test(s), s);
});

test('processTable lists this process with its parent and a believable start time', () => {
  const rows = p.processTable({ markerName: WIN ? 'node.exe' : 'node', marker: 'platform.test' });
  assert.ok(Array.isArray(rows) && rows.length > 2);
  const me = rows.find((r) => r.pid === process.pid);
  assert.ok(me, 'this process is in the table');
  assert.equal(me.ppid, process.ppid);
  assert.match(me.start, /^\d+$/);
  const started = Date.now() - process.uptime() * 1000;
  assert.ok(Math.abs(me.startMs - started) < 5000, `startMs ${me.startMs} vs ${started}`);
  assert.equal(me.marker, true, 'the marker is judged on this process\'s own command line');
  assert.ok(rows.filter((r) => r.marker).every((r) => /^node(\.exe)?$/i.test(r.name)), 'only the named program is marked');
  assert.ok(!rows.some((r) => 'cmd' in r || 'commandLine' in r), 'no command line leaves the probe');
});

test('processChain walks from a process to its parents, marks only the first row, and is empty for a pid that is gone', () => {
  const chain = p.processChain(process.pid, { marker: 'platform.test' });
  assert.equal(chain[0].pid, process.pid);
  assert.equal(chain[0].marker, true);
  assert.equal(chain[1].pid, process.ppid, 'it reaches the parent');
  assert.ok(chain.slice(1).every((r) => r.marker === false));
  assert.ok(chain.length <= 8);
  const gone = Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout);
  assert.deepEqual(p.processChain(gone), []);
});

test('procStartMatches compares a registry procStart with a row: true, false, or null when it cannot tell', () => {
  const [me] = p.processChain(process.pid, { depth: 1 });
  assert.equal(p.procStartMatches(me.start, me), true);
  const other = WIN ? String(BigInt(me.start) + 50000000n) : String(BigInt(me.start) + 500n);
  assert.equal(p.procStartMatches(other, me), false);
  assert.equal(p.procStartMatches('not-digits', me), null);
  assert.equal(p.procStartMatches(me.start, null), null);
  assert.equal(p.procStartMatches(me.start, { ...me, start: '' }), null);
  if (WIN) assert.equal(p.procStartMatches(String(BigInt(me.start) - (BigInt(me.start) % 10000000n) + 9999999n), me), true, 'the same FILETIME second');
});

test('processAlive: this process yes, a finished one no', () => {
  assert.equal(p.processAlive(process.pid), true);
  const gone = Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout);
  assert.equal(p.processAlive(gone), false);
});

test('killTree ends a spawned child and the grandchild it started; an exited child is never killed', async () => {
  const script = "const { spawn } = require('child_process'); const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); console.log(g.pid); setInterval(() => {}, 1000);";
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'], ...p.spawnOptionsForTree() });
  const grandchild = await new Promise((resolve) => child.stdout.once('data', (d) => resolve(Number(String(d).trim()))));
  assert.ok(p.processAlive(grandchild));
  const closed = new Promise((r) => child.once('exit', r));
  assert.equal(p.killTree(child), true);
  await closed;
  let gone = false;
  for (let i = 0; i < 40 && !gone; i++) { gone = !p.processAlive(grandchild); if (!gone) await new Promise((r) => setTimeout(r, 100)); }
  assert.ok(gone, 'the grandchild went with it');
  assert.equal(p.killTree(child), false, 'a child that has exited is left alone');
});

test('processName and perOs resolve per-OS config values, with defaults', () => {
  assert.equal(p.processName('bun', { win32: 'bun.exe', linux: 'bun' }), WIN ? 'bun.exe' : 'bun');
  assert.equal(p.processName('bun', 'custom'), 'custom');
  assert.equal(p.processName('bun'), WIN ? 'bun.exe' : 'bun');
  assert.equal(p.processName('claude'), WIN ? 'claude.exe' : 'claude');
  assert.deepEqual(p.perOs({ win32: ['a'], linux: ['b'] }), WIN ? ['a'] : ['b']);
  assert.deepEqual(p.perOs(['x']), ['x']);
});

test('the per-user folders: the handover in the temp folder, the Telegram folder in the repo state, the session folder under ~/.claude, unless set', () => {
  assert.equal(p.handoverPath(), join(tmpdir(), 'nova-session-handoff.md'));
  assert.equal(p.telegramStateDir({}), join(p.mainRepoDir(), 'state', 'telegram'));
  assert.equal(p.telegramStateDir({ TELEGRAM_STATE_DIR: '/t' }), '/t');
  assert.equal(p.sessionsDir({}), join(homedir(), '.claude', 'sessions'));
  assert.equal(p.sessionsDir({ NOVA_LAUNCHER_SESSIONS_DIR: '/s' }), '/s');
});

test('normDir: forward slashes, no trailing slash, lower case on Windows only', () => {
  assert.equal(p.normDir('C:\\Users\\Sam\\Nova\\'), WIN ? 'c:/users/sam/nova' : 'C:/Users/Sam/Nova');
  assert.equal(p.normDir('/home/Sam/nova/'), WIN ? '/home/sam/nova' : '/home/Sam/nova');
});

test('node ops/platform.mjs info prints one JSON line naming the OS, multiplexer and folders', () => {
  const r = spawnSync(process.execPath, [PLATFORM, 'info'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout.trim());
  assert.deepEqual(Object.keys(j), ['os', 'mux', 'slug', 'transcriptDir', 'store', 'handoverPath']);
  assert.equal(j.os, process.platform);
  assert.equal(j.handoverPath, p.handoverPath());
  assert.ok(j.store.startsWith(j.transcriptDir));
  assert.equal(spawnSync(process.execPath, [PLATFORM, 'nonsense'], { encoding: 'utf8' }).status, 2);
});
