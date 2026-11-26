// cron-guard.test.mjs: the in-session cron guard (.claude/hooks/cron-guard.mjs). The hook runs as its own process, fed
// the PreToolUse event JSON Claude Code sends, against a throwaway host config and manifest.
// Run: node --test state/hooks/cron-guard.test.mjs   (or: node state/hooks/test-all.mjs)
//
// Each case asserts from outside: what the hook prints (a deny, or nothing for allow) and its exit code.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { testTemp } from './test-temp.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const HOOK = join(ROOT, '.claude', 'hooks', 'cron-guard.mjs');
const SHIPPED = JSON.parse(readFileSync(join(ROOT, 'ops', 'clock', 'host.json'), 'utf8'));

const JOBS = [
  { name: 'advance', enabled: true, cron: '28 8-21 * * *', prompt: '[nova-job:advance] x' },
  { name: 'nightly-backup', enabled: true, cron: '47 2 * * *', prompt: '[nova-job:nightly-backup] x' },
  { name: 'old-watch', enabled: false, cron: '0 9 * * *', prompt: '[nova-job:old-watch] x' },
];

function world({ schedule = {}, jobs = JOBS, rawCrons = null, rawConfig = null } = {}) {
  const dir = testTemp('nova-cron-guard-test-');
  const state = join(dir, 'state');
  mkdirSync(state);
  const cfg = join(dir, 'host.json');
  const crons = join(dir, 'crons.json');
  writeFileSync(cfg, rawConfig !== null ? rawConfig : JSON.stringify({ ...SHIPPED, schedule: { ...SHIPPED.schedule, ...schedule } }));
  writeFileSync(crons, rawCrons !== null ? rawCrons : JSON.stringify({ jobs }));
  const env = { ...process.env, NOVA_LAUNCHER_STATE: state, NOVA_HOST_CONFIG: cfg, NOVA_HOST_CRONS: crons };
  return {
    call(toolInput, { tool = 'CronCreate', over = {} } = {}) {
      const input = typeof toolInput === 'string' ? toolInput : JSON.stringify({ session_id: 's1', hook_event_name: 'PreToolUse', tool_name: tool, tool_input: toolInput });
      const r = spawnSync(process.execPath, [HOOK], { input, env: { ...env, ...over }, encoding: 'utf8' });
      return { status: r.status, out: r.stdout.trim() ? JSON.parse(r.stdout.trim()) : null };
    },
  };
}

const denied = (r) => !!(r.out && r.out.hookSpecificOutput && r.out.hookSpecificOutput.permissionDecision === 'deny');
const job = (name) => `[nova-job:${name}] Run procedures/x.md.`;

test('a recurring cron for an enabled manifest job is denied: the host runs it', () => {
  const w = world();
  for (const name of ['advance', 'nightly-backup']) {
    const r = w.call({ cron: '1 * * * *', prompt: job(name) });
    assert.equal(r.status, 0);
    assert.ok(denied(r), name);
    assert.match(r.out.hookSpecificOutput.permissionDecisionReason, new RegExp(`host runs ${name}`));
    assert.match(r.out.hookSpecificOutput.permissionDecisionReason, /crons\.json/);
  }
});

test('a one-off, an untagged prompt, a one-shot or follow-up tag, and a disabled or unknown job all pass', () => {
  const w = world();
  for (const input of [
    { cron: '1 * * * *', prompt: job('advance'), recurring: false },
    { cron: '1 * * * *', prompt: 'check the build again' },
    { cron: '1 * * * *', prompt: '[nova-oneshot:dentist] reminder' },
    { cron: '1 * * * *', prompt: '[nova-followup:abc] look again' },
    { cron: '1 * * * *', prompt: job('old-watch') },
    { cron: '1 * * * *', prompt: job('not-in-manifest') },
  ]) {
    const r = w.call(input);
    assert.equal(r.status, 0);
    assert.equal(r.out, null, JSON.stringify(input));
  }
});

test('with the host schedule off, every job is the session\'s again', () => {
  const w = world({ schedule: { enabled: false } });
  assert.equal(w.call({ cron: '1 * * * *', prompt: job('advance') }).out, null);
});

test('a prompt naming several jobs is denied when any one of them is the host\'s', () => {
  const w = world();
  assert.ok(denied(w.call({ cron: '1 * * * *', prompt: `${job('not-in-manifest')} then ${job('advance')}` })));
});

test('other tools are never touched', () => {
  const w = world();
  for (const tool of ['CronList', 'CronDelete', 'Bash']) assert.equal(w.call({ prompt: job('advance') }, { tool }).out, null);
});

test('it fails open on anything it cannot read', () => {
  for (const opts of [{ rawCrons: '{ not json' }, { rawConfig: 'nope' }, { rawCrons: '{"jobs": 3}' }]) {
    const w = world(opts);
    const r = w.call({ cron: '1 * * * *', prompt: job('advance') });
    assert.equal(r.status, 0);
    assert.equal(r.out, null, JSON.stringify(opts));
  }
  const w = world();
  const r = w.call('this is not an event');
  assert.equal(r.status, 0);
  assert.equal(r.out, null);
});

test('the test overrides are honoured only with a test state folder', () => {
  const w = world({ jobs: [] });
  // With the overrides, the manifest has no jobs: allowed.
  assert.equal(w.call({ cron: '1 * * * *', prompt: job('advance') }).out, null);
  // Without the state folder, the shipped files are read instead, and the overrides ignored: whatever the shipped
  // manifest says, the call exits 0.
  const r = w.call({ cron: '1 * * * *', prompt: job('advance') }, { over: { NOVA_LAUNCHER_STATE: '' } });
  assert.equal(r.status, 0);
});
