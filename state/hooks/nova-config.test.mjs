// nova-config.test.mjs — the repo, Claude Code folder and owner-settings resolver.
//
// British English in prose and comments; American English in identifiers.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  moduleRepoDir, mainRepoDir, projectSlug, transcriptDirFor, memoryStoreFor, readConfig, ownerChatId,
  inTestWorld, DEFAULT_OFF_HOURS,
} from './nova-config.mjs';
import { testTemp } from './test-temp.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const CLI = join(HERE, 'nova-config.mjs');

test('moduleRepoDir is two folders above state/hooks', () => {
  assert.equal(moduleRepoDir(), resolve(HERE, '..', '..'));
});

test('mainRepoDir is a folder that exists and is stable', () => {
  const a = mainRepoDir();
  assert.equal(typeof a, 'string');
  assert.ok(a.length > 0);
  assert.equal(mainRepoDir(), a);
});

test('projectSlug: every character that is not a letter or digit becomes a hyphen', () => {
  if (process.platform === 'win32') {
    assert.equal(projectSlug('C:\\Users\\sam\\nova'), 'C--Users-sam-nova');
    assert.equal(projectSlug('C:/Users/sam/my.nova_kit'), 'C--Users-sam-my-nova-kit');
  } else {
    assert.equal(projectSlug('/home/sam/nova'), '-home-sam-nova');
    assert.equal(projectSlug('/home/sam/my.nova_kit/'), '-home-sam-my-nova-kit');
  }
  assert.match(projectSlug(moduleRepoDir()), /^[A-Za-z0-9-]+$/);
});

test('transcriptDirFor and memoryStoreFor sit under ~/.claude/projects', () => {
  const repo = moduleRepoDir();
  assert.equal(transcriptDirFor(repo), join(homedir(), '.claude', 'projects', projectSlug(repo)));
  assert.equal(memoryStoreFor(repo), join(transcriptDirFor(repo), 'memory'));
});

test('readConfig: a missing file reads as nulls and the default Off-hours', () => {
  const dir = testTemp('nova-config-');
  const cfg = readConfig(dir);
  assert.deepEqual({ ...cfg, offHours: { ...cfg.offHours } }, {
    assistantName: null, ownerName: null, ownerTelegramChatId: null, timezone: null,
    offHours: { ...DEFAULT_OFF_HOURS },
  });
});

test('readConfig: an invalid file reads as nulls', () => {
  const dir = testTemp('nova-config-');
  mkdirSync(join(dir, 'config'));
  writeFileSync(join(dir, 'config', 'nova.json'), '{ not json');
  assert.equal(readConfig(dir).assistantName, null);
});

test('readConfig: a partial file keeps what is valid and nulls the rest', () => {
  const dir = testTemp('nova-config-');
  mkdirSync(join(dir, 'config'));
  writeFileSync(join(dir, 'config', 'nova.json'), JSON.stringify({
    assistantName: 'Nova', ownerName: '  ', ownerTelegramChatId: 'not-digits', offHours: { start: '23:00', end: '9am' },
  }));
  const cfg = readConfig(dir);
  assert.equal(cfg.assistantName, 'Nova');
  assert.equal(cfg.ownerName, null);
  assert.equal(cfg.ownerTelegramChatId, null);
  assert.equal(cfg.timezone, null);
  assert.deepEqual({ ...cfg.offHours }, { start: '23:00', end: DEFAULT_OFF_HOURS.end });
});

test('readConfig: a full file reads through, a numeric chat id as a string', () => {
  const dir = testTemp('nova-config-');
  mkdirSync(join(dir, 'config'));
  writeFileSync(join(dir, 'config', 'nova.json'), JSON.stringify({
    assistantName: 'Nova', ownerName: 'Sam Rivers', ownerTelegramChatId: 111222333, timezone: 'Europe/London',
    offHours: { start: '21:30', end: '06:45' },
  }));
  const cfg = readConfig(dir);
  assert.equal(cfg.ownerName, 'Sam Rivers');
  assert.equal(cfg.ownerTelegramChatId, '111222333');
  assert.equal(cfg.timezone, 'Europe/London');
  assert.deepEqual({ ...cfg.offHours }, { start: '21:30', end: '06:45' });
});

test('ownerChatId: NOVA_OWNER_CHAT_ID wins in a test world; blank falls through to the config', () => {
  const world = { NOVA_STORE: join(testTemp('nova-config-world-'), 'memory') };
  assert.equal(ownerChatId({ ...world, NOVA_OWNER_CHAT_ID: ' 424242 ' }), '424242');
  assert.equal(ownerChatId({ ...world, NOVA_OWNER_CHAT_ID: '' }), readConfig().ownerTelegramChatId);
  assert.equal(ownerChatId({}), readConfig().ownerTelegramChatId);
});

test('ownerChatId: NOVA_OWNER_CHAT_ID is ignored outside a test world', () => {
  const cfg = readConfig().ownerTelegramChatId;
  assert.equal(ownerChatId({ NOVA_OWNER_CHAT_ID: '424242' }), cfg, 'no test signal at all');
  assert.equal(ownerChatId({ NOVA_OWNER_CHAT_ID: '424242', NOVA_STORE: memoryStoreFor(mainRepoDir()) }), cfg, 'the live store');
  assert.equal(ownerChatId({ NOVA_OWNER_CHAT_ID: '424242', NOVA_STORE: join(memoryStoreFor(mainRepoDir()), 'sub') }), cfg, 'a folder in the live store');
  assert.equal(ownerChatId({ NOVA_OWNER_CHAT_ID: '424242', NOVA_STORE: dirname(memoryStoreFor(mainRepoDir())) }), cfg, 'a folder holding the live store');
  assert.equal(ownerChatId({ NOVA_OWNER_CHAT_ID: '424242', NOVA_LAUNCHER_STATE: join(moduleRepoDir(), 'state', 'launcher') }), cfg, 'the live state folder');
  assert.equal(ownerChatId({ NOVA_OWNER_CHAT_ID: '424242', NOVA_STORE: '//server/share/memory' }), cfg, 'a UNC store');
});

test('inTestWorld: a store or launcher state folder that is not a live one', () => {
  const t = testTemp('nova-config-world-');
  assert.equal(inTestWorld({ NOVA_STORE: join(t, 'memory') }), true);
  assert.equal(inTestWorld({ NOVA_LAUNCHER_STATE: join(t, 'state') }), true);
  assert.equal(inTestWorld({ NOVA_STORE: join(t, 'missing', 'deeper', 'memory') }), true, 'a missing folder');
  assert.equal(inTestWorld({ NOVA_STORE: join(mainRepoDir(), 'state', '..', 'state', 'x') }), false, 'the live state folder through ..');
  assert.equal(inTestWorld({ NOVA_LAUNCHER_STATE: join(moduleRepoDir(), 'state') }), false, 'the live state folder');
  if (process.platform === 'win32') {
    assert.equal(inTestWorld({ NOVA_STORE: join(t, 'memory.') }), false, 'a trailing dot');
    assert.equal(inTestWorld({ NOVA_STORE: join(t, 'MEMORY~1') }), false, 'a short name');
  }
  assert.equal(inTestWorld({}), false);
  assert.equal(inTestWorld({ NOVA_STORE: '' }), false);
  assert.equal(inTestWorld({ NOVA_STORE: memoryStoreFor(mainRepoDir()) }), false);
});

test('CLI prints each path for the main checkout, and refuses an unknown command', () => {
  const run = (arg) => execFileSync(process.execPath, [CLI, arg], { encoding: 'utf8' }).trim();
  const repo = run('repo');
  assert.equal(repo, mainRepoDir());
  assert.equal(run('slug'), projectSlug(repo));
  assert.equal(run('transcripts'), transcriptDirFor(repo));
  assert.equal(run('store'), memoryStoreFor(repo));
  assert.throws(() => execFileSync(process.execPath, [CLI, 'nope'], { stdio: 'ignore' }), (e) => e.status === 2);
});
