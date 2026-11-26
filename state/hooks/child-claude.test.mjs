// child-claude.test.mjs: ops/child-claude.mjs, the one way Nova starts a child Claude. The child must never carry
// NOVA_LIVE (it would stamp itself as her) or TELEGRAM_STATE_DIR (its Telegram plugin would take her bot's poller).
// A stand-in `claude` on PATH reports what it got; no real claude runs.
// Run: node --test state/hooks/child-claude.test.mjs   (or: node state/hooks/test-all.mjs)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { testTemp } from './test-temp.mjs';
import { childEnv } from '../../ops/child-claude.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const WRAPPER = join(HERE, '..', '..', 'ops', 'child-claude.mjs');
const WIN = process.platform === 'win32';

// A folder holding a stand-in claude that prints its argv and the two variables, then exits with STUB_EXIT.
function stubBin() {
  const bin = join(testTemp('nova-child-claude-'), 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'claude-stub.mjs'), [
    "const e = process.env;",
    "const has = (k) => Object.keys(e).some((x) => x.toUpperCase() === k);",
    "process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), live: has('NOVA_LIVE'), tg: has('TELEGRAM_STATE_DIR'), keep: e.NOVA_TEST_KEEP || null }) + '\\n');",
    "process.exit(Number(e.STUB_EXIT || 0));",
  ].join('\n'));
  if (WIN) writeFileSync(join(bin, 'claude.cmd'), `@"${process.execPath}" "%~dp0claude-stub.mjs" %*\r\n`);
  else {
    writeFileSync(join(bin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/claude-stub.mjs" "$@"\n`);
    chmodSync(join(bin, 'claude'), 0o755);
  }
  return bin;
}

function run(args, extra = {}) {
  const bin = stubBin();
  const env = { ...process.env };
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
  const path = `${bin}${delimiter}${env[pathKey]}`;
  for (const k of Object.keys(env)) if (k.toUpperCase() === 'PATH') delete env[k];
  Object.assign(env, { PATH: path, NOVA_LIVE: '1', TELEGRAM_STATE_DIR: '/her/telegram', NOVA_TEST_KEEP: 'kept' }, extra);
  const r = spawnSync(process.execPath, [WRAPPER, ...args], { encoding: 'utf8', env });
  let out = null;
  try { out = JSON.parse(r.stdout.trim().split('\n').pop()); } catch { /* none */ }
  return { status: r.status, out, stderr: r.stderr };
}

test('childEnv drops NOVA_LIVE and TELEGRAM_STATE_DIR in any letter case, and keeps the rest', () => {
  const env = childEnv({ NOVA_LIVE: '1', TELEGRAM_STATE_DIR: '/x', nova_live: '1', Telegram_State_Dir: '/y', PATH: '/bin', OTHER: 'o' });
  assert.deepEqual(env, { PATH: '/bin', OTHER: 'o' });
});

test('the wrapper starts claude with its arguments intact, without her two variables, and passes the exit code back', () => {
  const r = run(['-p', "what's on today, in one line", '--agent', 'nova-legwork']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(r.out.argv, ['-p', "what's on today, in one line", '--agent', 'nova-legwork']);
  assert.equal(r.out.live, false, 'no NOVA_LIVE: the child never stamps itself as her');
  assert.equal(r.out.tg, false, 'no TELEGRAM_STATE_DIR: the child never polls her bot');
  assert.equal(r.out.keep, 'kept', 'the rest of the environment passes through');
  assert.equal(run(['-p', 'x'], { STUB_EXIT: '3' }).status, 3);
  // Through a Windows .cmd shim, text cmd.exe would mangle is refused rather than passed changed.
  if (WIN) for (const a of ['say "hi"', '100%', 'two\nlines', 'C:\\work\\']) assert.equal(run(['-p', a]).status, 2, a);
});

test('no claude on PATH is exit 127 with a reason', () => {
  const env = { ...process.env, NOVA_LIVE: '1' };
  for (const k of Object.keys(env)) if (k.toUpperCase() === 'PATH') delete env[k];
  env.PATH = testTemp('nova-child-claude-empty-');
  const r = spawnSync(process.execPath, [WRAPPER, '-p', 'x'], { encoding: 'utf8', env });
  assert.equal(r.status, 127);
  assert.match(r.stderr, /claude is not on PATH/);
});
