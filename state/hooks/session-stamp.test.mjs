// session-stamp.test.mjs — the session-stamp hook (.claude/hooks/session-stamp.mjs, ) run as its own
// process, fed hook events on stdin as Claude Code sends them, against a throwaway stamps folder; and its wiring in
// .claude/settings.json.
// Run: node --test state/hooks/session-stamp.test.mjs   (or: node state/hooks/test-all.mjs)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, readFileSync, writeFileSync, existsSync, readdirSync, utimesSync, mkdirSync, chmodSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { testTemp } from './test-temp.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const HOOK = join(ROOT, '.claude', 'hooks', 'session-stamp.mjs');
const SID = '0b7c2a51-1d4e-4f7a-9c3b-5e6f7a8b9c0d';

// The environment the hook runs in, without the inbox variables or the live marker of whatever session runs this
// suite.
function hookEnv(extra) {
  const env = { ...process.env, ...extra };
  for (const k of ['CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_CODE_MESSAGING_TOKEN', 'NOVA_LIVE']) if (!(extra && k in extra)) delete env[k];
  return env;
}

function world() {
  const dir = testTemp('nova-stamp-test-');
  const stamps = join(dir, 'stamps');
  return {
    stamps,
    inboxPath: join(dir, 'inbox.json'),
    fire(event, extra = {}, raw, envExtra = {}) {
      const input = raw !== undefined ? raw : JSON.stringify({ session_id: SID, transcript_path: 'C:/example/t.jsonl', cwd: 'C:/example/nova',
        hook_event_name: event, prompt: 'a prompt the stamp must not keep', tool_input: { command: 'echo secret-ish' }, ...extra });
      const r = spawnSync(process.execPath, [HOOK], { input, encoding: 'utf8', env: hookEnv({ NOVA_SESSION_STAMP_DIR: stamps, ...envExtra }) });
      return { status: r.status, out: r.stdout, err: r.stderr };
    },
    read(id = SID) { const p = join(stamps, `${id}.json`); return existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : null; },
    inbox() { return existsSync(join(dir, 'inbox.json')) ? JSON.parse(readFileSync(join(dir, 'inbox.json'), 'utf8')) : null; },
    done() { rmSync(dir, { recursive: true, force: true }); },
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('a prompt makes her busy; tool events are progress; Stop makes her idle; the hook prints nothing and exits 0', async () => {
  const w = world();
  try {
    let r = w.fire('UserPromptSubmit');
    assert.equal(r.status, 0);
    assert.equal(r.out, '', 'UserPromptSubmit output would join her context');
    const a = w.read();
    assert.equal(a.state, 'busy');
    assert.equal(a.sessionId, SID);
    assert.equal(a.lastEvent, 'UserPromptSubmit');
    await sleep(15);
    w.fire('PreToolUse', { tool_name: 'Bash' });
    await sleep(15);
    r = w.fire('PostToolUse', { tool_name: 'Bash' });
    const b = w.read();
    assert.equal(b.state, 'busy');
    assert.ok(b.lastProgressAt > a.lastProgressAt);
    assert.equal(b.since, a.since, 'busy since the prompt');
    assert.equal(b.startedAt, a.startedAt);
    w.fire('PostToolUseFailure', { tool_name: 'Bash' });
    assert.equal(w.read().state, 'busy');
    await sleep(15);
    r = w.fire('Stop');
    const c = w.read();
    assert.equal(c.state, 'idle');
    assert.ok(c.since > a.since);
    assert.equal(r.out, '');
  } finally { w.done(); }
});

test('a turn ended by an API error (StopFailure) makes her idle, as Stop does', async () => {
  const w = world();
  try {
    w.fire('UserPromptSubmit');
    w.fire('PreToolUse', { tool_name: 'Bash' });
    const busy = w.read();
    assert.equal(busy.state, 'busy');
    await sleep(15);
    const r = w.fire('StopFailure', { error: 'overloaded' });
    assert.equal(r.status, 0);
    assert.equal(r.out, '');
    const after = w.read();
    assert.equal(after.state, 'idle');
    assert.equal(after.lastEvent, 'StopFailure');
    assert.ok(after.lastProgressAt > busy.lastProgressAt);
  } finally { w.done(); }
});

test('the idle prompt notification (a turn interrupted, now waiting for input) makes her idle, and is not progress', async () => {
  const w = world();
  try {
    w.fire('UserPromptSubmit');
    const busy = w.read();
    await sleep(15);
    w.fire('Notification', { notification_type: 'idle_prompt', message: 'Claude is waiting for your input' });
    const after = w.read();
    assert.equal(after.state, 'idle');
    assert.equal(after.lastProgressAt, busy.lastProgressAt, 'waiting at the prompt is not work');
    assert.ok(after.since > busy.since);
  } finally { w.done(); }
});

test('a permission prompt keeps her busy: a turn waiting on an answer is not idle', async () => {
  const w = world();
  try {
    w.fire('UserPromptSubmit');
    const busy = w.read();
    await sleep(15);
    w.fire('Notification', { notification_type: 'permission_prompt', message: 'Claude needs your permission' });
    assert.deepEqual(w.read(), busy);
  } finally { w.done(); }
});

test('a subagent\'s StopFailure or idle prompt never makes her idle mid-turn', () => {
  const w = world();
  try {
    w.fire('UserPromptSubmit');
    w.fire('StopFailure', { error: 'rate_limit', agent_id: 'agent-1', agent_type: 'nova-worker' });
    w.fire('Notification', { notification_type: 'idle_prompt', agent_id: 'agent-1' });
    assert.equal(w.read().state, 'busy');
  } finally { w.done(); }
});

test('the stamp keeps no text from the event: no prompt, no tool input, no transcript path', () => {
  const w = world();
  try {
    w.fire('UserPromptSubmit');
    w.fire('PreToolUse', { tool_name: 'Bash' });
    const text = readFileSync(join(w.stamps, `${SID}.json`), 'utf8');
    for (const s of ['a prompt', 'secret-ish', 't.jsonl', 'Bash', 'C:/example']) assert.ok(!text.includes(s), s);
    assert.deepEqual(Object.keys(JSON.parse(text)).sort(), ['at', 'lastEvent', 'lastProgressAt', 'live', 'sessionId', 'since', 'startedAt', 'state']);
  } finally { w.done(); }
});

test('a subagent\'s tool calls after her turn has ended are progress, never busy', async () => {
  const w = world();
  try {
    w.fire('UserPromptSubmit');
    w.fire('Stop');
    const idle = w.read();
    await sleep(15);
    w.fire('PreToolUse', { tool_name: 'Read', agent_id: 'agent-1', agent_type: 'nova-worker' });
    w.fire('PostToolUse', { tool_name: 'Read', agent_id: 'agent-1', agent_type: 'nova-worker' });
    w.fire('SubagentStop', { agent_id: 'agent-1', agent_type: 'nova-worker' });
    const after = w.read();
    assert.equal(after.state, 'idle');
    assert.equal(after.since, idle.since);
    assert.ok(after.lastProgressAt > idle.lastProgressAt);
  } finally { w.done(); }
});

test('SessionStart is idle, except after a compaction mid-turn; SessionEnd is ended', () => {
  const w = world();
  try {
    w.fire('SessionStart', { source: 'startup' });
    assert.equal(w.read().state, 'idle');
    w.fire('UserPromptSubmit');
    w.fire('SessionStart', { source: 'compact' });
    assert.equal(w.read().state, 'busy');
    w.fire('SessionEnd', { reason: 'prompt_input_exit' });
    assert.equal(w.read().state, 'ended');
  } finally { w.done(); }
});

test('each session has its own stamp', () => {
  const w = world();
  try {
    w.fire('UserPromptSubmit');
    w.fire('Stop', { session_id: 'second-session-1' });
    assert.equal(w.read().state, 'busy');
    assert.equal(w.read('second-session-1').state, 'idle');
  } finally { w.done(); }
});

test('bad input writes nothing and still exits 0: not JSON, no session id, a session id that is a path, an unknown event', () => {
  const w = world();
  try {
    for (const r of [w.fire('', {}, 'not json'), w.fire('', {}, ''), w.fire('Stop', { session_id: undefined }),
      w.fire('Stop', { session_id: '../../escape' }), w.fire('Stop', { session_id: 'a\\b' }), w.fire('Notification')]) {
      assert.equal(r.status, 0);
      assert.equal(r.out, '');
    }
    assert.ok(!existsSync(w.stamps) || readdirSync(w.stamps).length === 0);
    assert.ok(!existsSync(join(w.stamps, '..', '..', 'escape.json')));
  } finally { w.done(); }
});

test('a stamp made read-only is made writable again and written: one attribute change cannot freeze her state', async () => {
  const w = world();
  try {
    w.fire('UserPromptSubmit');
    w.fire('Stop');
    const p = join(w.stamps, `${SID}.json`);
    chmodSync(p, 0o444);
    await sleep(15);
    const r = w.fire('UserPromptSubmit');
    assert.equal(r.status, 0);
    assert.equal(r.out, '');
    assert.equal(w.read().state, 'busy', 'the new turn is recorded');
    assert.ok(statSync(p).mode & 0o200, 'the stamp is writable again');
    assert.deepEqual(readdirSync(w.stamps).filter((n) => n.endsWith('.tmp')), [], 'no temporary file left behind');
  } finally { try { chmodSync(join(w.stamps, `${SID}.json`), 0o666); } catch { /* gone */ } w.done(); }
});

test('a stamp path that is a directory is left alone: the hook still exits 0 and leaves no temporary file', () => {
  const w = world();
  try {
    mkdirSync(join(w.stamps, `${SID}.json`), { recursive: true });
    const r = w.fire('UserPromptSubmit');
    assert.equal(r.status, 0);
    assert.equal(r.out, '');
    assert.deepEqual(readdirSync(w.stamps).filter((n) => n.endsWith('.tmp')), []);
  } finally { w.done(); }
});

test('SessionStart clears stamps untouched for a week', () => {
  const w = world();
  try {
    mkdirSync(w.stamps, { recursive: true });
    const old = join(w.stamps, 'old-session.json');
    const recent = join(w.stamps, 'recent-session.json');
    writeFileSync(old, '{}');
    writeFileSync(recent, '{}');
    const eightDays = (Date.now() - 8 * 24 * 3600 * 1000) / 1000;
    utimesSync(old, eightDays, eightDays);
    w.fire('SessionStart', { source: 'startup' });
    assert.ok(!existsSync(old));
    assert.ok(existsSync(recent));
  } finally { w.done(); }
});

// ---------------------------------------------------------------------------
// The inbox record
// ---------------------------------------------------------------------------

const PIPE = String.raw`\\.\pipe\LOCAL\cc-msg-0123456789abcdef0123456789abcdef`;
const OTHER = String.raw`\\.\pipe\LOCAL\cc-msg-fedcba9876543210fedcba9876543210`;
// The live session's environment: the launcher's launch command sets NOVA_LIVE=1.
const LIVE_ENV = { NOVA_LIVE: '1' };
const INBOX_ENV = { ...LIVE_ENV, CLAUDE_CODE_MESSAGING_SOCKET: `uds:${PIPE}`, CLAUDE_CODE_MESSAGING_TOKEN: 'fixture-inbox-token-0001' };

test('the stamp says live only for the session the launcher started (NOVA_LIVE=1); any other session writes no inbox record', () => {
  const w = world();
  try {
    w.fire('SessionStart', { source: 'startup' }, undefined, { CLAUDE_CODE_MESSAGING_SOCKET: `uds:${PIPE}`, CLAUDE_CODE_MESSAGING_TOKEN: 'fixture-inbox-token-0001' });
    assert.equal(w.read().live, false, 'a session started by hand, or the installer');
    assert.equal(w.inbox(), null, 'it is never woken: no inbox record');
    w.fire('SessionStart', { source: 'startup' }, undefined, { ...INBOX_ENV, NOVA_LIVE: 'yes' });
    assert.equal(w.read().live, false, 'only the exact value counts');
    assert.equal(w.inbox(), null);
    w.fire('SessionStart', { source: 'startup' }, undefined, INBOX_ENV);
    assert.equal(w.read().live, true);
    assert.equal(w.inbox().sessionId, SID);
  } finally { w.done(); }
});

test('her inbox socket and token are recorded beside the stamps on SessionStart, and nothing is printed', () => {
  const w = world();
  try {
    const r = w.fire('SessionStart', { source: 'startup' }, undefined, INBOX_ENV);
    assert.equal(r.status, 0);
    assert.equal(r.out, '');
    const rec = w.inbox();
    assert.deepEqual(Object.keys(rec).sort(), ['at', 'sessionId', 'socket', 'token', 'v']);
    assert.deepEqual([rec.v, rec.sessionId, rec.socket, rec.token], [1, SID, `uds:${PIPE}`, 'fixture-inbox-token-0001']);
  } finally { w.done(); }
});

test('the record is rewritten only when her socket, session or token changes, and never by a subagent event', async () => {
  const w = world();
  try {
    w.fire('SessionStart', { source: 'startup' }, undefined, INBOX_ENV);
    const first = w.inbox();
    await sleep(20);
    w.fire('PreToolUse', { tool_name: 'Bash' }, undefined, INBOX_ENV);
    assert.equal(w.inbox().at, first.at, 'unchanged: not rewritten');
    w.fire('PreToolUse', { tool_name: 'Bash', agent_id: 'a1' }, undefined, { ...INBOX_ENV, CLAUDE_CODE_MESSAGING_SOCKET: OTHER });
    assert.equal(w.inbox().socket, `uds:${PIPE}`, 'a subagent event leaves it');
    w.fire('UserPromptSubmit', {}, undefined, { ...INBOX_ENV, CLAUDE_CODE_MESSAGING_SOCKET: OTHER });
    assert.equal(w.inbox().socket, OTHER);
  } finally { w.done(); }
});

test("SessionEnd removes the record when it is this session's own; a socket that is not a local pipe or path records nothing", () => {
  const w = world();
  try {
    w.fire('SessionStart', { source: 'startup' }, undefined, INBOX_ENV);
    w.fire('SessionEnd', {}, undefined, INBOX_ENV);
    assert.equal(w.inbox(), null);
    w.fire('SessionStart', { source: 'startup' }, undefined, { ...LIVE_ENV, CLAUDE_CODE_MESSAGING_SOCKET: `uds:${PIPE}`, CLAUDE_CODE_MESSAGING_TOKEN: 'bad token!' });
    assert.equal(w.inbox(), null, 'a token that is not a token');
    w.fire('SessionEnd', {}, undefined, INBOX_ENV);
    w.fire('SessionStart', { source: 'startup' }, undefined, { ...INBOX_ENV, CLAUDE_CODE_MESSAGING_SOCKET: 'uds:/tmp/../etc/sock' });
    assert.equal(w.inbox(), null, 'a path that climbs');
    w.fire('SessionStart', { source: 'startup' }, undefined, { ...INBOX_ENV, CLAUDE_CODE_MESSAGING_SOCKET: '//evil.example/pipe' });
    assert.equal(w.inbox(), null, 'not a local named pipe');
    w.fire('SessionStart', { source: 'startup' }, undefined, LIVE_ENV);
    assert.equal(w.inbox(), null, 'no inbox at all');
  } finally { w.done(); }
});

test('a socket with no token (a Linux Unix socket) is recorded without one', () => {
  const w = world();
  try {
    w.fire('SessionStart', { source: 'startup' }, undefined, { ...LIVE_ENV, CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/claude-1000/cc-msg-0123.sock' });
    const rec = w.inbox();
    assert.deepEqual(Object.keys(rec).sort(), ['at', 'sessionId', 'socket', 'v']);
    assert.equal(rec.socket, '/tmp/claude-1000/cc-msg-0123.sock');
    // A token that appears later is a change, and is recorded.
    w.fire('PreToolUse', { tool_name: 'Bash' }, undefined, { ...LIVE_ENV, CLAUDE_CODE_MESSAGING_SOCKET: '/tmp/claude-1000/cc-msg-0123.sock', CLAUDE_CODE_MESSAGING_TOKEN: 'fixture-inbox-token-0002' });
    assert.equal(w.inbox().token, 'fixture-inbox-token-0002');
  } finally { w.done(); }
});

test('settings.json runs the hook on every event the watchdog reads, with a short timeout and no matcher that narrows it, except on Notification', () => {
  const s = JSON.parse(readFileSync(join(ROOT, '.claude', 'settings.json'), 'utf8'));
  const cmd = 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/session-stamp.mjs"';
  for (const ev of ['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Stop', 'StopFailure', 'SubagentStop', 'SessionStart', 'SessionEnd']) {
    const groups = (s.hooks[ev] || []).filter((g) => g.hooks.some((h) => h.command === cmd));
    assert.equal(groups.length, 1, ev);
    assert.ok(groups[0].matcher === undefined || groups[0].matcher === '', `${ev} is not narrowed`);
    const h = groups[0].hooks.find((x) => x.command === cmd);
    assert.ok(h.timeout <= 5, ev);
  }
  // Notification runs it for the idle prompt only: every other notification would be a process for nothing.
  const n = (s.hooks.Notification || []).filter((g) => g.hooks.some((h) => h.command === cmd));
  assert.equal(n.length, 1, 'Notification');
  assert.equal(n[0].matcher, 'idle_prompt');
  assert.ok(n[0].hooks.find((x) => x.command === cmd).timeout <= 5);
});
