// settings.test.mjs — static checks on .claude/settings.json: it parses, every hook script it names
// exists, the gate guard is wired exactly (CLAUDE.md, The gate; docs/adr/0005), the Door push matches
// inject-door.mjs, and nothing in it is an absolute path.
// Run: node --test state/hooks/settings.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const raw = readFileSync(join(REPO, '.claude', 'settings.json'), 'utf8');
const s = JSON.parse(raw);
const GUARD = { matcher: '^(Edit|Write|MultiEdit|Bash|PowerShell)$', command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/gate-guard.mjs"' };

const allHooks = () => Object.entries(s.hooks).flatMap(([event, entries]) =>
  entries.flatMap((e) => e.hooks.map((h) => ({ event, matcher: e.matcher, ...h }))));

test('the model, output style and memory settings', () => {
  assert.equal(s.model, 'claude-opus-5-5');
  assert.equal(s.outputStyle, 'Nova');
  assert.equal(s.autoMemoryEnabled, false);
  assert.equal(s.disableAllHooks, undefined);
});

test('the Telegram plugin is not enabled for the project: only the live session polls, from its own state folder', () => {
  assert.equal((s.enabledPlugins || {})['telegram@claude-plugins-official'], undefined);
});

test('settings env never sets the owner chat id or a test-world signal', () => {
  for (const k of ['NOVA_OWNER_CHAT_ID', 'NOVA_STORE', 'NOVA_LAUNCHER_STATE']) assert.equal((s.env || {})[k], undefined, k);
});

test('every hook command runs node on a script under $CLAUDE_PROJECT_DIR that exists', () => {
  for (const h of allHooks()) {
    assert.equal(h.type, 'command');
    const m = /^node "\$CLAUDE_PROJECT_DIR\/([^"]+)"$/.exec(h.command);
    assert.ok(m, `${h.event}: ${h.command}`);
    assert.ok(existsSync(join(REPO, m[1])), `${h.event}: ${m[1]} exists`);
  }
});

test('the gate guard is wired once, first in PreToolUse, exactly as the contract says', () => {
  const pre = s.hooks.PreToolUse;
  const guards = allHooks().filter((h) => h.command.includes('.claude/hooks/gate-guard.mjs'));
  assert.equal(guards.length, 1);
  assert.equal(pre[0].matcher, GUARD.matcher);
  assert.equal(pre[0].hooks[0].command, GUARD.command);
  assert.equal(pre[0].hooks[0].timeout, 10);
});

test('the gate guard and the path gate agree that this file keeps the wiring, and on the contract', async () => {
  const g = await import(pathToFileURL(join(REPO, '.claude', 'hooks', 'gate-guard.mjs')).href);
  const p = await import(pathToFileURL(join(REPO, 'state', 'hooks', 'self-improve-apply.mjs')).href);
  assert.equal(g.keepsGuardWiring(raw), true);
  assert.deepEqual(p.settingsKeepGuard(raw), { ok: true });
  for (const m of [g, p]) {
    assert.equal(m.GUARD_MATCHER, GUARD.matcher);
    assert.equal(m.GUARD_COMMAND, GUARD.command);
    assert.equal(m.GUARD_MIN_TIMEOUT, 10);
  }
});

test('the gate guard and the path gate agree on every near miss', async () => {
  const g = await import(pathToFileURL(join(REPO, '.claude', 'hooks', 'gate-guard.mjs')).href);
  const p = await import(pathToFileURL(join(REPO, 'state', 'hooks', 'self-improve-apply.mjs')).href);
  const variant = (mutate) => { const v = JSON.parse(raw); mutate(v, v.hooks.PreToolUse[0], v.hooks.PreToolUse[0].hooks[0]); return JSON.stringify(v); };
  for (const [why, text] of [
    ['echo trick', variant((_v, _e, h) => { h.command = 'echo .claude/hooks/gate-guard.mjs'; })],
    ['extra argument', variant((_v, _e, h) => { h.command += ' --off'; })],
    ['low timeout', variant((_v, _e, h) => { h.timeout = 0.001; })],
    ['no timeout', variant((_v, _e, h) => { delete h.timeout; })],
    ['missing matcher', variant((_v, e) => { delete e.matcher; })],
    ['hooks off', variant((v) => { v.disableAllHooks = true; })],
    ['chat id in env', variant((v) => { v.env = { ...v.env, NOVA_OWNER_CHAT_ID: '1' }; })],
  ]) {
    assert.equal(g.keepsGuardWiring(text), false, `guard: ${why}`);
    assert.equal(p.settingsKeepGuard(text).ok, false, `path gate: ${why}`);
  }
});

test('the Door push matcher equals inject-door.mjs DOOR_MATCHER', async () => {
  const { DOOR_MATCHER } = await import(pathToFileURL(join(REPO, 'state', 'hooks', 'inject-door.mjs')).href);
  const e = s.hooks.PreToolUse.find((x) => x.hooks.some((h) => h.command.includes('state/hooks/inject-door.mjs')));
  assert.ok(e, 'inject-door is wired on PreToolUse');
  assert.equal(e.matcher, DOOR_MATCHER);
});

test('no absolute path anywhere in the file', () => {
  assert.doesNotMatch(raw, /[A-Za-z]:[\\/]|\/home\/|\/Users\//);
});

test('force, delete and mirror pushes are denied; no push is pre-allowed, so a push to main goes through backup.mjs and its private check', () => {
  assert.ok(!s.permissions.allow.some((r) => /git push/.test(r)), 'no allow rule for git push');
  assert.ok(s.permissions.allow.includes('Bash(node ops/backup.mjs)'));
  // Claude Code reads a trailing :* as its prefix form, so a rule that also holds another * is taken literally and
  // warned about at every start: no rule mixes the two.
  for (const r of [...s.permissions.allow, ...s.permissions.deny]) assert.ok(!(/:\*\)$/.test(r) && r.slice(0, -3).includes('*')), r);
  for (const f of ['--force*', '-f*', '--delete*', '-d*', '--mirror*']) {
    assert.ok(s.permissions.deny.includes(`Bash(git push* ${f})`), f);
    assert.ok(s.permissions.deny.includes(`Bash(git -C * push* ${f})`), `-C ${f}`);
  }
  assert.ok(s.permissions.deny.includes('Read(/state/secrets/**)'));
  assert.ok(s.permissions.deny.includes('Edit(/.claude/settings.local.json)'));
});

test('the Telegram folder fences only the token and the allowlist: the inbox the plugin saves photos to stays readable', () => {
  for (const f of ['.env', 'access.json']) {
    for (const tool of ['Read', 'Edit']) assert.ok(s.permissions.deny.includes(`${tool}(/state/telegram/${f})`), `${tool} ${f}`);
  }
  assert.ok(!s.permissions.deny.some((r) => /state\/telegram\/(\*|inbox)/.test(r)), 'the inbox is not denied');
});
