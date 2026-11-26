// launcher.test.mjs: the launcher (ops/launcher.mjs) run as its own process against a fake multiplexer
// (fixtures/launcher/fake-mux.mjs), a throwaway session registry and a throwaway state folder.
// Run: node --test state/hooks/launcher.test.mjs   (or: node state/hooks/test-all.mjs)
//
// Each case scripts the screens a start-up shows, runs the launcher, and asserts on what it did from outside: the
// multiplexer calls it made (what it typed, which keys it pressed, what it created or killed), its one JSON line, its
// exit code, and the files it wrote. Nothing here starts a multiplexer, Claude Code or a terminal. The dry run against
// the real multiplexer is launcher-smoke.test.mjs.

import assert from 'node:assert/strict';
import { mkdirSync, rmSync, readFileSync, writeFileSync, existsSync, readdirSync, utimesSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { classifyRecord } from './memory-turns.mjs';
import { cases } from './fixtures/host/cases.mjs';
import { testTemp } from './test-temp.mjs';
import { OS, attachHint, launchLine, processChain, processName, perOs, telegramStateDir } from '../../ops/platform.mjs';
import { readConfig } from './nova-config.mjs';

// Every case here runs the launcher against its own fake multiplexer, registry and state folder, and none asserts how
// long a launch took, so they run several at once (fixtures/host/cases.mjs).
const { test, runCases } = cases();

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const LAUNCHER = join(ROOT, 'ops', 'launcher.mjs');
const FAKE = join(HERE, 'fixtures', 'launcher', 'fake-mux.mjs');
const SHIPPED = JSON.parse(readFileSync(join(ROOT, 'ops', 'launcher.json'), 'utf8'));
// What a live launch adds to the shipped command and its environment: Remote Control under her name, the live marker
// and her Telegram state folder.
const REMOTE_NAME = readConfig(ROOT).assistantName || 'Nova';
const LIVE_COMMAND = [...SHIPPED.command, '--remote-control', REMOTE_NAME];
const LIVE_ENV = { NOVA_LIVE: '1', TELEGRAM_STATE_DIR: telegramStateDir({}).replace(/\\/g, '/') };
// The launcher takes its repo from its own location, so a registered session counts only in this checkout.
const REPO = ROOT;
// The same folder as Claude Code may spell it in its registry: on Windows another case and a trailing separator.
const REPO_SPELT = OS === 'win32' ? `${ROOT.replace(/\//g, '\\').toUpperCase()}\\` : `${ROOT}/`;

// A development-channel dialog, drawn inside a frame as Ink draws dialogs, and the allowlist entry the test config
// carries for it (the shipped config allows no dialog: Nova loads no development channel).
const DEV_DIALOG = { id: 'dev-channels', title: 'WARNING: Loading development channels', require: ['I am using this for local development', 'Channels:'],
  channels: ['server:test-channel'], selected: '^\\s*[^\\w\\s]\\s*1\\.\\s+I am using this for local development', keys: ['Enter'], settleSec: 0.5 };
const devDialog = ({ channels = 'server:test-channel', selected = 1, title = 'WARNING: Loading development channels' } = {}) => [
  '╭──────────────────────────────────────────────╮',
  `│ ${title}`,
  '│',
  '│ --dangerously-load-development-channels is for local channel development only.',
  '│ Please use --channels to run a list of approved channels.',
  `│ Channels: ${channels}`,
  '│',
  `│ ${selected === 1 ? '❯' : ' '} 1. I am using this for local development`,
  `│ ${selected === 2 ? '❯' : ' '} 2. Exit`,
  '╰──────────────────────────────────────────────╯',
].join('\n');
const LOADING = { text: 'Claude Code v2.1.304\n  loading MCP servers…', after: { captures: 2, goto: 2 } };
const PROMPT = { text: '╭────╮\n│ > {{input}} │\n╰────╯\n  ? for shortcuts', registry: 'idle', onLine: 3 };
// C-d stands for anything that ends Claude Code once she is up (a crash, or /exit from the restart handler).
const BUSY = { text: '✻ Booting…', registry: 'busy', keys: { 'C-d': 4 } };
const EXITS = { exits: true };
const HAPPY = [{ text: devDialog(), keys: { Enter: 1 } }, LOADING, PROMPT, BUSY, EXITS];
const TRUST = '│ Do you trust the files in this folder?\n│ ❯ 1. Yes, proceed\n│   2. No, exit\n│ Enter to confirm · Esc to cancel';

// This process's own start time, so a registry entry carrying its pid reads as a live session.
const procStart = () => processChain(process.pid, { depth: 1 })[0].start;
const deadPid = () => Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))'], { encoding: 'utf8' }).stdout.trim());

function world({ screens = HAPPY, sessions = {}, config = {}, registry = [], stamps = [], registryPid = process.pid, slowCaptureMs = 0, fake = {} } = {}) {
  const dir = testTemp('nova-launcher-test-');
  const sessionsDir = join(dir, 'sessions');
  const stampDir = join(dir, 'stamps');
  const state = join(dir, 'state');
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(stampDir, { recursive: true });
  for (const e of registry) writeFileSync(join(sessionsDir, `${e.pid}.json`), JSON.stringify(e));
  for (const st of stamps) writeFileSync(join(stampDir, `${st.sessionId}.json`), JSON.stringify(st));
  const cfg = {
    ...SHIPPED, pollMs: 25, startTimeoutSec: 60, stableSec: 0.6, wakeConfirmSec: 1.5, lockStaleSec: 600,
    dialogs: [DEV_DIALOG], stalePoller: { ...SHIPPED.stalePoller, waitSec: 1 }, ...config,
  };
  const cfgPath = join(dir, 'launcher.json');
  writeFileSync(cfgPath, JSON.stringify(cfg));
  const statePath = join(dir, 'fake-mux.json');
  writeFileSync(statePath, JSON.stringify({
    sessions, script: { launchPrefix: 'claude ', start: 0, screens },
    registry: { dir: sessionsDir, cwd: REPO_SPELT, pid: registryPid },
    ...(slowCaptureMs ? { slowCaptureMs } : {}), ...fake,
  }));
  const env = {
    ...process.env, NOVA_LAUNCHER_MUX: FAKE, NOVA_LAUNCHER_SESSIONS_DIR: sessionsDir, NOVA_SESSION_STAMP_DIR: stampDir, NOVA_LAUNCHER_STATE: state,
    FAKE_MUX_STATE: statePath, HOME: join(dir, 'home'), USERPROFILE: join(dir, 'home'), TEMP: join(dir, 'tmp'), TMP: join(dir, 'tmp'),
  };
  mkdirSync(env.HOME, { recursive: true });
  mkdirSync(env.TEMP, { recursive: true });
  return {
    dir, cfg, state, sessionsDir,
    run(extra = [], envOver = {}) {
      // Asynchronous, so this process stays free while the launcher probes its pid in the registry.
      return new Promise((resolveRun) => {
        const child = spawn(process.execPath, [LAUNCHER, '--config', cfgPath, ...extra], { env: { ...env, ...envOver } });
        let out = '';
        child.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
        child.stderr.setEncoding('utf8').on('data', (d) => { out += d; });
        child.on('close', (status) => {
          const last = out.trim().split('\n').pop();
          let result = null;
          try { result = JSON.parse(last); } catch { /* reported below */ }
          resolveRun({ status, out, result });
        });
      });
    },
    // A multiplexer call made from outside the launcher, as the owner or a crash would act on the pane.
    poke(...a) { spawnSync(process.execPath, [FAKE, ...a], { env }); },
    mux() { const j = JSON.parse(readFileSync(statePath, 'utf8')); return { ...j, calls: j.calls || [] }; },
    lines(file) { const p = join(state, file); return existsSync(p) ? readFileSync(p, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []; },
    done() { rmSync(dir, { recursive: true, force: true }); },
  };
}

const calls = (w, name) => w.mux().calls.filter((c) => c[0] === name);
const typed = (w) => calls(w, 'send-keys').filter((c) => c.includes('-l')).map((c) => c[c.length - 1]);
const keys = (w) => calls(w, 'send-keys').filter((c) => !c.includes('-l')).map((c) => c[c.length - 1]);

// ---------------------------------------------------------------------------
// The shipped config
// ---------------------------------------------------------------------------

test('the shipped config launches claude with the Telegram channel, fresh, in a session named nova, and answers no dialog', () => {
  assert.equal(SHIPPED.session, 'nova');
  assert.ok(!('repoDir' in SHIPPED), 'the repo is where the launcher lives');
  assert.deepEqual(SHIPPED.command, ['claude', '--channels', 'plugin:telegram@claude-plugins-official']);
  assert.equal(SHIPPED.remoteControl, true, 'the owner reaches her from the Claude app too');
  assert.deepEqual(SHIPPED.dialogs, [], 'any start-up screen stops the launch for the owner');
});

test('the shipped wake line is never the owner, in every record shape a typed or queued line can take', () => {
  const line = SHIPPED.wakeLine;
  assert.ok(line.startsWith('[nova-internal:launcher]'));
  for (const rec of [
    { type: 'user', message: { role: 'user', content: line }, origin: { kind: 'human' }, promptSource: 'typed', turnOrigin: 'human' },
    { type: 'user', message: { role: 'user', content: line }, origin: { kind: 'human' } },
    { type: 'user', message: { role: 'user', content: line }, isMeta: true, promptSource: 'system' },
    { type: 'user', message: { role: 'user', content: line } },
    { type: 'attachment', attachment: { type: 'queued_command', prompt: line, origin: { kind: 'human' } } },
  ]) {
    const t = classifyRecord(rec);
    assert.ok(t, 'the record is a turn');
    assert.equal(t.authenticated, false, JSON.stringify(rec));
    assert.equal(t.channel, null);
  }
});

// ---------------------------------------------------------------------------
// Idempotency
// ---------------------------------------------------------------------------

const liveEntry = () => ({ pid: process.pid, cwd: REPO_SPELT, kind: 'interactive', status: 'idle', startedAt: 1, procStart: procStart() });

test('a live nova session already there: nothing is created, typed or pressed', async () => {
  const w = world({ sessions: { nova: { screen: 2, buffer: '', lines: [], keys: [], dead: false } }, registry: [liveEntry()] });
  try {
    const r = await w.run();
    assert.equal(r.status, 0, r.out);
    assert.equal(r.result.outcome, 'already-running');
    assert.equal(r.result.registered, true);
    assert.deepEqual(calls(w, 'new-session'), []);
    assert.deepEqual(calls(w, 'send-keys'), []);
    assert.deepEqual(calls(w, 'kill-session'), []);
  } finally { w.done(); }
});

test('a nova pane back at its shell prompt with no live session in her repo is replaced, not taken for Nova', async () => {
  const stale = { pid: deadPid(), cwd: REPO, kind: 'interactive', status: 'busy', startedAt: 1, procStart: '1' };
  const w = world({ sessions: { nova: { screen: -1, buffer: '', lines: ['claude --channels x'], keys: [], dead: false } }, registry: [stale] });
  try {
    const r = await w.run();
    assert.equal(r.result.outcome, 'launched', r.out);
    assert.equal(calls(w, 'kill-session').length, 1);
    assert.equal(calls(w, 'new-session').length, 1);
    assert.ok(w.lines('log.jsonl').some((l) => l.event === 'idle-shell-cleared'));
  } finally { w.done(); }
});

test('a nova pane at its shell prompt while a live session is registered in her repo is left alone', async () => {
  const w = world({ sessions: { nova: { screen: -1, buffer: '', lines: [], keys: [], dead: false } }, registry: [liveEntry()] });
  try {
    const r = await w.run();
    assert.equal(r.result.outcome, 'already-running', r.out);
    assert.deepEqual(calls(w, 'kill-session'), []);
    assert.deepEqual(calls(w, 'send-keys'), []);
  } finally { w.done(); }
});

test('a stopped launch still showing its dialog for the owner is left alone, though no session is registered yet', async () => {
  const w = world({ screens: [{ text: TRUST }], sessions: { nova: { screen: 0, buffer: '', lines: [], keys: [], dead: false } } });
  try {
    const r = await w.run();
    assert.equal(r.status, 0, r.out);
    assert.equal(r.result.outcome, 'already-running');
    assert.equal(r.result.registered, false);
    assert.deepEqual(calls(w, 'kill-session'), []);
    assert.deepEqual(calls(w, 'send-keys'), [], 'nothing typed or pressed into the dialog');
  } finally { w.done(); }
});

test('Claude Code ending after launch ends the pane, so the next run replaces it', async () => {
  const w = world({ registryPid: deadPid() });
  try {
    const first = await w.run();
    assert.equal(first.result.outcome, 'launched', first.out);
    w.poke('send-keys', '-t', 'nova', 'C-d');
    assert.equal(w.mux().sessions.nova.dead, true, 'the launch line ends the shell when Claude Code ends');
    const second = await w.run();
    assert.equal(second.result.outcome, 'launched', second.out);
    assert.ok(w.lines('log.jsonl').some((l) => l.event === 'dead-session-cleared'));
  } finally { w.done(); }
});

test('Nova registered live in her repo outside the multiplexer (started by hand): nothing is launched', async () => {
  const w = world({ registry: [liveEntry()] });
  try {
    const r = await w.run();
    assert.equal(r.status, 0, r.out);
    assert.equal(r.result.outcome, 'running-elsewhere');
    assert.deepEqual(calls(w, 'new-session'), []);
    assert.deepEqual(calls(w, 'send-keys'), []);
  } finally { w.done(); }
});

test('a session whose stamp says it is not the launcher session (the installer, one the owner started) does not hold the launch back', async () => {
  const w = world({ registry: [{ ...liveEntry(), sessionId: 'installer-1' }], stamps: [{ sessionId: 'installer-1', live: false, state: 'idle', at: Date.now() }] });
  try {
    const r = await w.run();
    assert.equal(r.result.outcome, 'launched', r.out);
  } finally { w.done(); }
  const her = world({ registry: [{ ...liveEntry(), sessionId: 'nova-1' }], stamps: [{ sessionId: 'nova-1', live: true, state: 'idle', at: Date.now() }] });
  try {
    const r = await her.run();
    assert.equal(r.result.outcome, 'running-elsewhere', 'her own live session does');
  } finally { her.done(); }
});

test('a registry entry left by a dead session, or by a pid since reused, does not hold the launch back', async () => {
  // The second entry carries this process's pid with a 1970 start time: the pid was reused, so it is not her.
  const w = world({ registry: [
    { pid: deadPid(), cwd: REPO, kind: 'interactive', status: 'busy', startedAt: 1, procStart: '1' },
    { pid: process.pid, cwd: REPO, kind: 'interactive', status: 'busy', startedAt: 1, procStart: '116444736000000000' },
  ] });
  try {
    const r = await w.run();
    assert.equal(r.result.outcome, 'launched', r.out);
  } finally { w.done(); }
});

test('a dead pane is cleared and replaced', async () => {
  const w = world({ sessions: { nova: { screen: -1, buffer: '', lines: [], keys: [], dead: true } } });
  try {
    const r = await w.run();
    assert.equal(r.result.outcome, 'launched', r.out);
    assert.equal(calls(w, 'kill-session').length, 1);
    assert.equal(calls(w, 'new-session').length, 1);
  } finally { w.done(); }
});

test('a second run while one holds the lock does nothing', async () => {
  const w = world();
  try {
    mkdirSync(w.state, { recursive: true });
    writeFileSync(join(w.state, 'launcher.lock'), '{}');
    const r = await w.run();
    assert.equal(r.result.outcome, 'launch-in-progress');
    assert.deepEqual(w.mux().calls, []);
  } finally { w.done(); }
});

test('a lock that says it was taken in the future is stale, not a run in progress', async () => {
  const w = world();
  try {
    mkdirSync(w.state, { recursive: true });
    const p = join(w.state, 'launcher.lock');
    writeFileSync(p, '{}');
    const future = new Date('2099-01-01T00:00:00Z');
    utimesSync(p, future, future);
    const r = await w.run();
    assert.equal(r.result.outcome, 'launched', r.out);
  } finally { w.done(); }
});

// ---------------------------------------------------------------------------
// The good path
// ---------------------------------------------------------------------------

test('launch: scrub and command in one line that ends the shell, Enter once on the dev-channel dialog, then the wake line once she is idle', async () => {
  const w = world();
  try {
    const r = await w.run();
    assert.equal(r.status, 0, r.out);
    assert.equal(r.result.outcome, 'launched');
    const created = calls(w, 'new-session');
    assert.equal(created.length, 1);
    assert.ok(created[0].includes('-d') && created[0].includes('nova') && created[0].includes(REPO));
    const t = typed(w);
    assert.equal(t.length, 2, JSON.stringify(t));
    assert.equal(t[0], launchLine(LIVE_COMMAND, LIVE_ENV),
      'CLAUDE* is scrubbed in the pane, then Claude Code runs as the live session with Remote Control, then the shell ends with her');
    assert.ok(t[0].includes('NOVA_LIVE') && t[0].includes('TELEGRAM_STATE_DIR') && t[0].includes('--remote-control'));
    assert.equal(t[1], SHIPPED.wakeLine);
    const sess = w.mux().sessions.nova;
    assert.deepEqual(sess.typed.map((x) => x.screen), [-1, 2], 'the wake goes to her idle prompt, never into a dialog');
    assert.deepEqual(sess.keys.map((k) => [k.key, k.screen]), [['Enter', -1], ['Enter', 0], ['Enter', 2]],
      'Enter after each typed line, and one key on the dialog');
    assert.deepEqual(w.lines('alerts.jsonl'), []);
    assert.deepEqual(w.lines('log.jsonl').map((l) => l.event), ['launch-sent', 'dialog-answered', 'wake-sent', 'launched']);
    assert.deepEqual(calls(w, 'kill-session'), [], 'the session is left running for the owner to attach to');
  } finally { w.done(); }
});

test('a fresh session: no handover or transcript is written, so boot takes its crash path unchanged', async () => {
  const w = world();
  try {
    const r = await w.run();
    assert.equal(r.result.outcome, 'launched', r.out);
    assert.deepEqual(readdirSync(join(w.dir, 'tmp')), [], 'nothing in TEMP, where the handover lives');
    assert.deepEqual(readdirSync(join(w.dir, 'home')), [], 'nothing in the home folder');
    assert.deepEqual(readdirSync(w.state).sort(), ['log.jsonl']);
    assert.ok(!typed(w)[0].match(/--continue|--resume|\s-c\s|\s-r\s/));
  } finally { w.done(); }
});

// ---------------------------------------------------------------------------
// Stops: never a blind answer
// ---------------------------------------------------------------------------

async function assertStopped(w, reason, { pressed = [] } = {}) {
  const r = await w.run();
  assert.equal(r.status, 2, r.out);
  assert.equal(r.result.outcome, 'stopped');
  assert.equal(r.result.reason, reason);
  assert.equal(r.result.attach, attachHint('nova'));
  assert.deepEqual(typed(w).length, 1, 'only the launch line was typed: no wake line');
  assert.deepEqual(w.mux().sessions.nova.keys.filter((k) => k.screen !== -1).map((k) => k.key), pressed);
  assert.deepEqual(w.lines('alerts.jsonl').map((a) => [a.source, a.reason, a.session]), [['launcher', reason, 'nova']]);
  assert.deepEqual(Object.keys(w.lines('alerts.jsonl')[0]).sort(), ['reason', 'session', 'source', 't'], 'no pane text in an alert');
  assert.ok(existsSync(join(w.state, 'launcher-pane.txt')), 'the last pane is kept for the owner');
  assert.deepEqual(calls(w, 'kill-session'), [], 'the session stays for the owner to answer by hand');
  return r;
}

test('a diff whose number wrapped onto a "-0." row is no dialog: the wake line still goes in', async () => {
  const diff = '      72 -- offsite until 18:0\n         -0.\n      73 -- Re-create the Qatar one-shot.';
  const w = world({ screens: [{ text: devDialog(), keys: { Enter: 1 } }, LOADING, { ...PROMPT, text: `${diff}\n${PROMPT.text}` }, BUSY, EXITS] });
  try {
    const r = await w.run();
    assert.equal(r.result.outcome, 'launched', r.out);
    assert.deepEqual(typed(w).slice(1), [SHIPPED.wakeLine]);
  } finally { w.done(); }
});

test('the watchdog reads a screen as asking by the launcher\'s own list', () => {
  const list = (file) => readFileSync(join(ROOT, ...file), 'utf8').match(/^const ASKING = .*$/m)?.[0];
  assert.ok(list(['ops', 'launcher.mjs']));
  assert.equal(list(['ops', 'clock', 'watchdog.mjs']), list(['ops', 'launcher.mjs']));
});

test('an unknown dialog stops the launch and raises an alert, with no key pressed', async () => {
  const w = world({ screens: [{ text: TRUST }] });
  try { await assertStopped(w, 'unknown-screen'); } finally { w.done(); }
});

// Claude Code's own first-run prompts, captured from a real first launch (fixtures/launcher/first-run-*.txt). Only the
// owner may answer them, so the launcher stops at once, presses nothing, and its reason tells the owner what to do.
const FIRST_RUN = (name) => readFileSync(join(HERE, 'fixtures', 'launcher', `first-run-${name}.txt`), 'utf8');

test('the trust-folder prompt stops the launch as a first-run prompt, with no key pressed', async () => {
  const w = world({ screens: [{ text: FIRST_RUN('trust') }] });
  try { await assertStopped(w, 'first-run-prompt'); } finally { w.done(); }
});

test('the external-imports prompt after an answered dialog stops the launch as a first-run prompt, never answered', async () => {
  const w = world({ screens: [{ text: devDialog(), keys: { Enter: 1 } }, { text: FIRST_RUN('imports'), keys: { Enter: 2 } }, BUSY] });
  try { await assertStopped(w, 'first-run-prompt', { pressed: ['Enter'] }); } finally { w.done(); }
});

test('a first-run prompt shown while her session registers idle still stops the launch: the wake line never answers it', async () => {
  const w = world({ screens: [{ text: FIRST_RUN('imports'), registry: 'idle', onLine: 1 }, BUSY] });
  try { await assertStopped(w, 'first-run-prompt'); } finally { w.done(); }
});

test('the shipped config names both first-run prompts by their stable text, and answers neither', () => {
  assert.deepEqual(SHIPPED.firstRun.map((f) => f.id).sort(), ['external-imports', 'trust-folder']);
  const flat = (t) => t.replace(/[─-╿]/g, ' ').replace(/\s+/g, ' ');
  for (const [id, name] of [['trust-folder', 'trust'], ['external-imports', 'imports']]) {
    const f = SHIPPED.firstRun.find((x) => x.id === id);
    assert.ok(f.require.every((p) => flat(FIRST_RUN(name)).includes(p)), id);
  }
  assert.ok(!SHIPPED.dialogs.some((d) => SHIPPED.firstRun.some((f) => f.require.some((p) => d.title.includes(p)))), 'no dialog entry answers a first-run prompt');
});

test('an unknown dialog while her session already registers idle is not answered by the wake line', async () => {
  const w = world({ screens: [{ text: devDialog(), keys: { Enter: 1 } }, { text: TRUST, registry: 'idle', onLine: 2 }, BUSY] });
  try { await assertStopped(w, 'unknown-screen', { pressed: ['Enter'] }); } finally { w.done(); }
});

test('a dialog that comes up between readiness and the wake line stops the launch', async () => {
  const w = world({ screens: [{ text: devDialog(), keys: { Enter: 1 } },
    { text: 'Claude Code v2.1.304', registry: 'idle', after: { captures: 1, goto: 2 } }, { text: TRUST, onLine: 3 }, BUSY] });
  try { await assertStopped(w, 'unknown-screen', { pressed: ['Enter'] }); } finally { w.done(); }
});

test('a dialog drawn between the wake text and its Enter takes no key: the launch stops with the text left unsent', async () => {
  const w = world({ screens: [{ text: devDialog(), keys: { Enter: 1 } }, LOADING,
    { ...PROMPT, onLine: undefined, onType: 3 }, { text: TRUST, keys: { Enter: 4 } }, BUSY] });
  try {
    const r = await w.run();
    assert.equal(r.status, 2, r.out);
    assert.equal(r.result.outcome, 'stopped');
    assert.equal(r.result.reason, 'unknown-screen');
    assert.deepEqual(typed(w), [typed(w)[0], SHIPPED.wakeLine], 'the wake text was typed');
    const sess = w.mux().sessions.nova;
    assert.deepEqual(sess.keys.map((k) => [k.key, k.screen]), [['Enter', -1], ['Enter', 0]],
      'no Enter after the wake text, so the late dialog is not answered');
    assert.equal(sess.screen, 3, 'the dialog is still showing for the owner');
    assert.deepEqual(w.lines('alerts.jsonl').map((a) => a.reason), ['unknown-screen']);
    assert.ok(existsSync(join(w.state, 'launcher-pane.txt')));
    assert.ok(!w.lines('log.jsonl').some((l) => l.event === 'wake-sent'));
  } finally { w.done(); }
});

test('the check between the wake text and its Enter ignores a ready marker the typed text hides', async () => {
  // A prompt placeholder used as readyText goes when text is typed over it; that alone must not stop the launch.
  const w = world({ config: { readyText: 'Try "' }, screens: [{ text: devDialog(), keys: { Enter: 1 } }, LOADING,
    { ...PROMPT, text: `${PROMPT.text}
  Try "fix lint errors"`, onLine: undefined, onType: 3 },
    { text: PROMPT.text, registry: 'idle', onLine: 4 }, BUSY, EXITS] });
  try {
    const r = await w.run();
    assert.equal(r.status, 0, r.out);
    assert.equal(r.result.outcome, 'launched');
  } finally { w.done(); }
});

test('a screen that changes on every look is not taken as stuck when each look is slower than stableSec', async () => {
  // A busy machine: every capture takes longer than stableSec, so two looks at the loading screen are more than
  // stableSec apart although the screen moved on at the very next look. A ready marker keeps the loading screen from
  // counting as ready, so the stuck check is what judges it. Only a screen unchanged over several looks stops the launch.
  const w = world({ slowCaptureMs: 700, config: { readyText: '? for shortcuts', startTimeoutSec: 30, wakeConfirmSec: 15 } });
  try {
    const r = await w.run();
    assert.equal(r.status, 0, r.out);
    assert.equal(r.result.outcome, 'launched');
  } finally { w.done(); }
});

test('a wake whose typing outlasts wakeConfirmSec on a busy machine is still looked for once after its Enter', async () => {
  // The look between the wake text and its Enter takes longer than wakeConfirmSec, so the deadline has passed by the
  // time the Enter is in. Her entry is busy by then; the launcher must look at it rather than give up unlooked.
  const w = world({ slowCaptureMs: 1200, config: { readyText: '? for shortcuts', startTimeoutSec: 30, wakeConfirmSec: 1 } });
  try {
    const r = await w.run();
    assert.equal(r.status, 0, r.out);
    assert.equal(r.result.outcome, 'launched');
  } finally { w.done(); }
});

test('an unchanged unknown screen still stops the launch when each look is slow', async () => {
  const w = world({ slowCaptureMs: 400, screens: [{ text: TRUST }], config: { startTimeoutSec: 30 } });
  try { await assertStopped(w, 'unknown-screen'); } finally { w.done(); }
});

test('a ready marker in the config is required before the wake line', async () => {
  const w = world({ config: { readyText: 'Nova is listening' } });
  try { await assertStopped(w, 'unknown-screen', { pressed: ['Enter'] }); } finally { w.done(); }
});

test('the dev-channel dialog naming another channel is not answered', async () => {
  const w = world({ screens: [{ text: devDialog({ channels: 'server:test-channel, server:other' }), keys: { Enter: 1 } }, LOADING, PROMPT, BUSY] });
  try { await assertStopped(w, 'dialog-mismatch'); } finally { w.done(); }
});

test('the dev-channel title with different wording is not answered', async () => {
  const text = devDialog().replace('I am using this for local development', 'I accept the risk');
  const w = world({ screens: [{ text, keys: { Enter: 1 } }, LOADING, PROMPT, BUSY] });
  try { await assertStopped(w, 'dialog-mismatch'); } finally { w.done(); }
});

test('the dev-channel dialog with Exit highlighted is not answered', async () => {
  const w = world({ screens: [{ text: devDialog({ selected: 2 }), keys: { Enter: 1 } }, LOADING, PROMPT, BUSY] });
  try { await assertStopped(w, 'dialog-not-selected'); } finally { w.done(); }
});

test('a dialog still showing after its one answer is not answered again', async () => {
  const w = world({ screens: [{ text: devDialog() }] });
  try { await assertStopped(w, 'dialog-persisted', { pressed: ['Enter'] }); } finally { w.done(); }
});

test('Claude Code exiting during start-up stops the launch', async () => {
  const w = world({ screens: [{ text: devDialog(), keys: { Enter: 1 } }, EXITS] });
  try { await assertStopped(w, 'exited-during-start', { pressed: ['Enter'] }); } finally { w.done(); }
});

test('the wake\'s Enter waits until her input row shows the wake text', async () => {
  const w = world({ fake: { echoLag: { captures: 3 } } });
  try {
    const r = await w.run();
    assert.equal(r.status, 0, r.out);
    assert.equal(r.result.outcome, 'launched');
    const sess = w.mux().sessions.nova;
    const wakeEnter = sess.keys.filter((k) => k.screen === 2);
    assert.equal(wakeEnter.length, 1, JSON.stringify(sess.keys));
    assert.ok(!wakeEnter[0].unshown, 'Enter was pressed while the typed wake text was not yet on screen');
  } finally { w.done(); }
});

// These two give the wake a wider window than the world's default: the second Enter comes a third of the way in, and on a
// loaded machine the looks before the first Enter can eat most of a short window, leaving no look after the second.
test('a wake Enter lost as a newline is pressed once more, and the wake goes in', async () => {
  const w = world({ fake: { swallowEnters: 1 }, config: { wakeConfirmSec: 9 } });
  try {
    const r = await w.run();
    assert.equal(r.status, 0, r.out);
    assert.equal(r.result.outcome, 'launched');
    const sess = w.mux().sessions.nova;
    assert.deepEqual(sess.keys.map((k) => [k.key, k.screen]), [['Enter', -1], ['Enter', 0], ['Enter', 2], ['Enter', 2]]);
    assert.deepEqual(sess.typed.map((x) => x.line).slice(1), [SHIPPED.wakeLine], 'the wake was typed once');
    assert.deepEqual(w.lines('log.jsonl').map((l) => l.event), ['launch-sent', 'dialog-answered', 'wake-sent', 'wake-enter-again', 'launched']);
  } finally { w.done(); }
});

test('Enter is pressed again at most once, so a wake still unsent raises the alert', async () => {
  const w = world({ fake: { swallowEnters: 5 }, config: { wakeConfirmSec: 6 } });
  try {
    const r = await w.run();
    assert.equal(r.status, 2, r.out);
    assert.equal(r.result.reason, 'wake-unconfirmed');
    assert.equal(w.mux().sessions.nova.keys.filter((k) => k.screen === 2).length, 2);
    assert.deepEqual(w.lines('alerts.jsonl').map((a) => a.reason), ['wake-unconfirmed']);
  } finally { w.done(); }
});

test('wake text that never shows in her input row stops the launch with no Enter', async () => {
  const w = world({ screens: [{ text: devDialog(), keys: { Enter: 1 } }, LOADING,
    { ...PROMPT, text: '╭────╮\n│ >  │\n╰────╯\n  ? for shortcuts' }, BUSY, EXITS] });
  try {
    const r = await w.run();
    assert.equal(r.status, 2, r.out);
    assert.equal(r.result.reason, 'unknown-screen');
    assert.equal(w.mux().sessions.nova.keys.filter((k) => k.screen === 2).length, 0);
  } finally { w.done(); }
});

test('a wake line her session never takes up raises an alert', async () => {
  const w = world({ screens: [{ text: devDialog(), keys: { Enter: 1 } }, LOADING, { ...PROMPT, onLine: undefined }] });
  try {
    const r = await w.run();
    assert.equal(r.status, 2, r.out);
    assert.equal(r.result.reason, 'wake-unconfirmed');
    assert.equal(typed(w).length, 2, 'the wake line was typed once, never repeated');
    assert.deepEqual(w.lines('alerts.jsonl').map((a) => a.reason), ['wake-unconfirmed']);
  } finally { w.done(); }
});

// ---------------------------------------------------------------------------
// A stale Telegram poller: ended before the launch only when nothing live owns it
// ---------------------------------------------------------------------------

const FAKE_PROCS = join(HERE, 'fixtures', 'launcher', 'fake-procs.mjs');
const BUN = processName('bun', SHIPPED.stalePoller.processName);
const SHELL_WRAPPER = perOs(SHIPPED.stalePoller.wrapperNames)[1];
const CLAUDE = processName('claude');
const fileTime = (ms) => String((BigInt(Math.round(ms)) + 11644473600000n) * 10000n);
const PID_AT = Date.now() - 3600000; // when the poller wrote bot.pid
// The poller as the plugin starts it: `bun run ... start` (a wrapper) runs `bun server.ts`, under Claude Code.
const POLLER = { pid: 5001, ppid: 5000, name: BUN, start: fileTime(PID_AT - 1000), cmd: 'bun server.ts' };
const WRAPPER = { pid: 5000, ppid: 4000, name: BUN, start: fileTime(PID_AT - 2000), cmd: 'bun run --cwd C:\\plugins\\telegram --shell=bun --silent start' };
const OWNER = { pid: 4000, ppid: 100, name: CLAUDE, start: fileTime(PID_AT - 3000), cmd: 'claude' };

// Adds a process-table stand-in and a bot.pid to a world; returns the env a run needs and readers for the table.
function withProcs(w, { table, survive = false, pid = 5001, pidFile = true, ...odd }) {
  const procsState = join(w.dir, 'fake-procs.json');
  const order = join(w.dir, 'call-order.txt');
  writeFileSync(procsState, JSON.stringify({ table, survive, ...odd }));
  const tg = join(w.dir, 'telegram');
  mkdirSync(tg, { recursive: true });
  if (pidFile) {
    writeFileSync(join(tg, 'bot.pid'), String(pid));
    utimesSync(join(tg, 'bot.pid'), PID_AT / 1000, PID_AT / 1000);
  }
  return {
    env: { NOVA_LAUNCHER_PROCS: FAKE_PROCS, FAKE_PROCS_STATE: procsState, NOVA_LAUNCHER_TELEGRAM_DIR: tg, FAKE_CALL_ORDER: order },
    procs: () => JSON.parse(readFileSync(procsState, 'utf8')),
    // Every process-table and multiplexer call, in the one order both stand-ins wrote it.
    order: () => (existsSync(order) ? readFileSync(order, 'utf8').trim().split('\n') : []),
    // How many times the table was read after the kill.
    chainsAfterKill: () => {
      const c = JSON.parse(readFileSync(procsState, 'utf8')).calls || [];
      const k = c.findIndex((x) => x[0] === 'kill');
      return k < 0 ? 0 : c.slice(k + 1).filter((x) => x[0] === 'chain').length;
    },
    kills: () => (JSON.parse(readFileSync(procsState, 'utf8')).calls || []).filter((c) => c[0] === 'kill'),
  };
}

const LAUNCH_EVENTS = ['launch-sent', 'dialog-answered', 'wake-sent', 'launched'];

test('a poller left by a dead session, under a wrapper whose own parent is gone, is ended before the launch', async () => {
  const w = world();
  const p = withProcs(w, { table: [POLLER, WRAPPER] });
  try {
    const r = await w.run([], p.env);
    assert.equal(r.result.outcome, 'launched', r.out);
    assert.deepEqual(p.kills(), [['kill', '5001']], 'only the poller bot.pid names, never its wrapper');
    assert.deepEqual(w.lines('log.jsonl').map((l) => l.event), ['stale-poller-ended', ...LAUNCH_EVENTS]);
    const order = p.order();
    assert.ok(order.includes('procs kill') && order.includes('mux new-session'), order.join(', '));
    assert.ok(order.lastIndexOf('procs chain') < order.indexOf('mux new-session'), 'ended, and seen gone, before the session was created');
    const chainCall = p.procs().calls.find((c) => c[0] === 'chain');
    assert.deepEqual(chainCall, ['chain', '5001', 'server.ts'], 'the marker is the config\'s, judged by the table reader');
  } finally { w.done(); }
});

test('a poller with a live owner above its wrapper is left alone, and the launch goes on', async () => {
  const w = world();
  const p = withProcs(w, { table: [POLLER, WRAPPER, OWNER] });
  try {
    const r = await w.run([], p.env);
    assert.equal(r.result.outcome, 'launched', r.out);
    assert.deepEqual(p.kills(), []);
    const kept = w.lines('log.jsonl').find((l) => l.event === 'stale-poller-kept');
    assert.equal(kept.why, 'owned');
  } finally { w.done(); }
});

test('a parent that started after its child is a reused pid, so the poller under it still counts as left behind', async () => {
  const w = world();
  const reused = { ...OWNER, pid: 5000, name: 'explorer.exe', start: fileTime(PID_AT + 600000) };
  const p = withProcs(w, { table: [POLLER, reused] });
  try {
    const r = await w.run([], p.env);
    assert.equal(r.result.outcome, 'launched', r.out);
    assert.deepEqual(p.kills(), [['kill', '5001']]);
  } finally { w.done(); }
});

for (const [name, proc, why] of [
  ['a process that is not the poller\'s program', { ...POLLER, name: 'node.exe' }, 'not-poller'],
  ['a bun process whose command line is not server.ts', { ...POLLER, cmd: 'bun build.ts' }, 'not-poller'],
  ['a process that started after bot.pid was written (a reused pid)', { ...POLLER, start: fileTime(PID_AT + 60000) }, 'pid-reused'],
]) {
  test(`bot.pid naming ${name} ends nothing`, async () => {
    const w = world();
    const p = withProcs(w, { table: [proc, WRAPPER] });
    try {
      const r = await w.run([], p.env);
      assert.equal(r.result.outcome, 'launched', r.out);
      assert.deepEqual(p.kills(), []);
      assert.equal(w.lines('log.jsonl').find((l) => l.event === 'stale-poller-kept').why, why);
    } finally { w.done(); }
  });
}

// A poller that will not end holds the token, so she would come up deaf on Telegram: the launch goes on (her terminal
// and Remote Control still work), and an alert with a fixed reason code tells the owner why her Telegram may not come up.
test('a poller that will not end is logged and alerted, and the launch still goes on', async () => {
  const w = world();
  const p = withProcs(w, { table: [POLLER, WRAPPER], survive: true });
  try {
    const r = await w.run([], p.env);
    assert.equal(r.result.outcome, 'launched', r.out);
    assert.deepEqual(w.lines('log.jsonl').map((l) => l.event), ['stale-poller-survived', ...LAUNCH_EVENTS]);
    assert.deepEqual(w.lines('alerts.jsonl').map((a) => a.reason), ['stale-poller-survived']);
  } finally { w.done(); }
});

test('a kill the system refuses is a poller that survived, with no wait for it to go', async () => {
  const w = world();
  const p = withProcs(w, { table: [POLLER, WRAPPER], killFails: true });
  try {
    const r = await w.run([], p.env);
    assert.equal(r.result.outcome, 'launched', r.out);
    assert.equal(p.chainsAfterKill(), 0, 'the table is not read again after a kill that failed');
    assert.deepEqual(w.lines('log.jsonl').map((l) => l.event), ['stale-poller-survived', ...LAUNCH_EVENTS]);
    assert.deepEqual(w.lines('alerts.jsonl').map((a) => a.reason), ['stale-poller-survived']);
  } finally { w.done(); }
});

test('the wait for a poller to go is bounded by waitSec, however slowly the table answers', async () => {
  const w = world({ config: { stalePoller: { ...SHIPPED.stalePoller, waitSec: 1 } } });
  const p = withProcs(w, { table: [POLLER, WRAPPER], survive: true, slowChainMs: 400 });
  try {
    const r = await w.run([], p.env);
    assert.equal(r.result.outcome, 'launched', r.out);
    assert.ok(p.chainsAfterKill() <= 4, `${p.chainsAfterKill()} looks after the kill, for a one-second wait`);
    assert.equal(w.lines('log.jsonl')[0].event, 'stale-poller-survived');
  } finally { w.done(); }
});

test('a process table that cannot be read is logged, nothing is ended, and the launch goes on', async () => {
  const w = world();
  const p = withProcs(w, { table: [POLLER, WRAPPER], failChain: true });
  try {
    const r = await w.run([], p.env);
    assert.equal(r.result.outcome, 'launched', r.out);
    assert.deepEqual(p.kills(), []);
    assert.deepEqual(w.lines('log.jsonl').map((l) => l.event), ['stale-poller-unread', ...LAUNCH_EVENTS]);
    assert.deepEqual(w.lines('alerts.jsonl'), []);
  } finally { w.done(); }
});

test('a parent with no start time that is not a wrapper counts as a live owner, so the poller is kept', async () => {
  const w = world();
  const p = withProcs(w, { table: [POLLER, WRAPPER, { ...OWNER, start: '' }] });
  try {
    const r = await w.run([], p.env);
    assert.equal(r.result.outcome, 'launched', r.out);
    assert.deepEqual(p.kills(), []);
    assert.equal(w.lines('log.jsonl').find((l) => l.event === 'stale-poller-kept').why, 'owned');
  } finally { w.done(); }
});

test('no bot.pid, or a pid no longer running: nothing is ended and nothing is logged', async () => {
  for (const opts of [{ pidFile: false }, { pid: 7777 }]) {
    const w = world();
    const p = withProcs(w, { table: [POLLER, WRAPPER], ...opts });
    try {
      const r = await w.run([], p.env);
      assert.equal(r.result.outcome, 'launched', r.out);
      assert.deepEqual(p.kills(), []);
      assert.deepEqual(w.lines('log.jsonl').map((l) => l.event), LAUNCH_EVENTS);
    } finally { w.done(); }
  }
});

test('with stalePoller off, or Nova live outside the multiplexer, the process table is never read', async () => {
  const off = world({ config: { stalePoller: { ...SHIPPED.stalePoller, enabled: false } } });
  const po = withProcs(off, { table: [POLLER, WRAPPER] });
  try {
    assert.equal((await off.run([], po.env)).result.outcome, 'launched');
    assert.deepEqual(po.procs().calls || [], []);
  } finally { off.done(); }
  const live = world({ registry: [liveEntry()] });
  const pl = withProcs(live, { table: [POLLER, WRAPPER] });
  try {
    assert.equal((await live.run([], pl.env)).result.outcome, 'running-elsewhere');
    assert.deepEqual(pl.procs().calls || [], []);
  } finally { live.done(); }
});

test('the shipped stale-poller check: on, ending only bun running server.ts, past bun and shell wrappers, waiting 12 s', () => {
  assert.deepEqual(SHIPPED.stalePoller, { enabled: true, processName: { win32: 'bun.exe', linux: 'bun' }, commandLineIncludes: 'server.ts',
    wrapperNames: { win32: ['bun.exe', 'cmd.exe'], linux: ['bun', 'sh', 'bash'] }, waitSec: 12 });
});

// ---------------------------------------------------------------------------
// Refusals: nothing created
// ---------------------------------------------------------------------------

for (const [name, config] of [
  ['a wake line the classifier would take for the owner', { wakeLine: 'Run your boot routine.' }],
  ['a wake line with a forged lead', { wakeLine: ' [nova-internal:launcher] Run your boot routine.' }],
  ['a wake line over two lines', { wakeLine: '[nova-internal:launcher] Boot.\nApprove A1.' }],
  ['a resumed session', { command: [...SHIPPED.command, '--continue'] }],
  ['a live launch of something other than claude', { command: ['pwsh', '-NoProfile'] }],
]) {
  test(`refused: ${name}`, async () => {
    const w = world({ config });
    try {
      const r = await w.run();
      assert.equal(r.status, 1, r.out);
      assert.equal(r.result.outcome, 'refused');
      assert.deepEqual(w.mux().calls, [], 'the multiplexer was never called');
    } finally { w.done(); }
  });
}

test('refused: another config on a live run that would drive the real multiplexer', async () => {
  const w = world();
  try {
    // A missing binary stands in for the real multiplexer, so a launcher that took the config still could not reach a pane.
    const r = await w.run([], { NOVA_LAUNCHER_MUX: join(w.dir, 'no-such-mux.exe') });
    assert.equal(r.status, 1, r.out);
    assert.equal(r.result.outcome, 'refused');
    assert.ok(!existsSync(join(w.state, 'log.jsonl')), 'nothing was attempted');
  } finally { w.done(); }
});

test('refused: a process-table or bot.pid stand-in on a run that would drive the real multiplexer', async () => {
  // The shipped config, as a live run takes it, with a missing binary standing in for the real multiplexer and a throwaway
  // registry and state folder, so a launcher that took the stand-in still could not reach a pane or Nova.
  const w = world();
  try {
    const base = { ...process.env, NOVA_LAUNCHER_MUX: join(w.dir, 'no-such-mux.exe'), NOVA_LAUNCHER_SESSIONS_DIR: w.sessionsDir, NOVA_LAUNCHER_STATE: w.state };
    for (const env of [{ NOVA_LAUNCHER_PROCS: FAKE_PROCS }, { NOVA_LAUNCHER_TELEGRAM_DIR: join(w.dir, 'telegram') }]) {
      const r = spawnSync(process.execPath, [LAUNCHER], { encoding: 'utf8', env: { ...base, ...env } });
      assert.equal(r.status, 1, r.stdout + r.stderr);
      assert.equal(JSON.parse(r.stdout.trim()).outcome, 'refused');
    }
    assert.ok(!existsSync(join(w.state, 'log.jsonl')), 'nothing was attempted');
  } finally { w.done(); }
});

test('refused: a process-table stand-in without a bot.pid folder, so a test never reads the live bot.pid', async () => {
  const w = world();
  try {
    const r = await w.run([], { NOVA_LAUNCHER_PROCS: FAKE_PROCS, TELEGRAM_STATE_DIR: join(w.dir, 'telegram') });
    assert.equal(r.status, 1, r.out);
    assert.equal(r.result.outcome, 'refused');
    assert.deepEqual(w.mux().calls, []);
  } finally { w.done(); }
});

for (const [name, sp] of [
  ['a stalePoller entry that is incomplete', { enabled: true, processName: 'bun.exe' }],
  ['a stalePoller entry with no wait', { enabled: true, processName: 'bun.exe', commandLineIncludes: 'server.ts', wrapperNames: ['bun.exe'] }],
  ['a stalePoller wait longer than a minute', { ...SHIPPED.stalePoller, waitSec: 600 }],
]) {
  test(`refused: ${name}`, async () => {
    const w = world({ config: { stalePoller: sp } });
    try {
      const r = await w.run();
      assert.equal(r.status, 1, r.out);
      assert.deepEqual(w.mux().calls, []);
    } finally { w.done(); }
  });
}

test('refused: --session outside a dry run, and a dry-run session not named nova-dryrun', async () => {
  const w = world();
  try {
    assert.equal((await w.run(['--session', 'nova-x'])).status, 1);
    assert.equal((await w.run(['--dry-run', '--session', 'nova'])).status, 1);
    assert.deepEqual(w.mux().calls, []);
  } finally { w.done(); }
});

runCases('launcher cases');
