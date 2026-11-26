// telegram-reply-guard.test.mjs: the Stop hook that holds a Telegram answer to the reply tool
// (.claude/hooks/telegram-reply-guard.mjs).
// Run: node --test state/hooks/telegram-reply-guard.test.mjs   (or: node state/hooks/test-all.mjs)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { testTemp } from './test-temp.mjs';
import { decide, BLOCK_MESSAGE } from '../../.claude/hooks/telegram-reply-guard.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const HOOK = resolve(HERE, '..', '..', '.claude', 'hooks', 'telegram-reply-guard.mjs');

const tg = (text, source = 'plugin:telegram:telegram') => ({
  type: 'user', message: { role: 'user', content: `<channel source="${source}" chat_id="4242" message_id="7">${text}</channel>` },
});
const cron = (text) => ({ type: 'user', message: { role: 'user', content: `[nova-job:advance] ${text}` } });
const says = (text) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } });
const tool = (name, input = {}) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name, input }] } });
const toolResult = (text) => ({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: text }] } });
const REPLY = 'mcp__plugin_telegram_telegram__reply';

function run(stdin, { recs = null } = {}) {
  const dir = testTemp('nova-reply-guard-');
  const log = join(dir, 'guard.log');
  let input = stdin;
  if (recs) {
    const t = join(dir, 'transcript.jsonl');
    writeFileSync(t, recs.map((r) => JSON.stringify(r)).join('\n') + '\n');
    input = JSON.stringify({ transcript_path: t, stop_hook_active: false, ...(stdin || {}) });
  }
  const r = spawnSync(process.execPath, [HOOK], { input, encoding: 'utf8', env: { ...process.env, NOVA_REPLY_GUARD_LOG: log } });
  return { code: r.status, err: r.stderr, log: existsSync(log) ? readFileSync(log, 'utf8') : '' };
}

// --- decide -------------------------------------------------------------------

test('a Telegram message answered as transcript text only is blocked', () => {
  assert.equal(decide([tg('how is the house move going?'), says('All boxes are booked.')]).block, true);
});

test('an answer sent through reply or edit_message is allowed', () => {
  assert.equal(decide([tg('status?'), says('Drafting.'), tool(REPLY, { text: 'All on track.' })]).block, false);
  assert.equal(decide([tg('status?'), says('Drafting.'), tool('mcp__plugin_telegram_telegram__edit_message')]).block, false);
});

test('a reaction alone is not an answer when text was written', () => {
  assert.equal(decide([tg('ping'), tool('mcp__plugin_telegram_telegram__react'), says('On it.')]).block, true);
});

test('a silent turn (no text) after a Telegram message is allowed', () => {
  assert.equal(decide([tg('ok thanks'), tool('mcp__plugin_telegram_telegram__react')]).block, false);
});

test('a later cron or tool result does not move the anchor off the Telegram turn', () => {
  assert.equal(decide([tg('book club tonight?'), cron('look around'), toolResult('nothing'), says('Yes, at 7.')]).block, true);
  assert.equal(decide([tg('book club tonight?'), cron('look around'), says('Yes, at 7.'), tool(REPLY)]).block, false);
});

test('a transcript with no Telegram message, or the plain source spelling, is judged correctly', () => {
  assert.equal(decide([cron('look around'), says('Nothing to do.')]).block, false);
  assert.equal(decide([tg('hi', 'telegram'), says('Hello.')]).block, true);
});

test('flat records ({ role, content }) are read too', () => {
  assert.equal(decide([{ role: 'user', content: '<channel source="plugin:telegram:telegram">hi</channel>' }, { role: 'assistant', content: [{ type: 'text', text: 'Hello.' }] }]).block, true);
});

// --- the hook process -----------------------------------------------------------

test('the hook blocks with exit 2 and the message on stderr, and logs the decision', () => {
  const r = run(null, { recs: [tg('where are we?'), says('Here.')] });
  assert.equal(r.code, 2);
  assert.equal(r.err, BLOCK_MESSAGE);
  assert.match(r.log, / BLOCK tgIdx=0\/2 text-without-reply\n$/);
});

test('loop safety: stop_hook_active allows at once, even when the turn would block', () => {
  const r = run({ stop_hook_active: true }, { recs: [tg('where are we?'), says('Here.')] });
  assert.equal(r.code, 0);
  assert.equal(r.err, '');
  assert.match(r.log, /ALLOW loop-guard: stop_hook_active/);
});

test('errors fail open and are logged: bad stdin, no transcript path, unreadable or empty transcript', () => {
  const bad = run('not json');
  assert.equal(bad.code, 0);
  assert.match(bad.log, /ALLOW error: unparseable stdin/);
  const none = run(JSON.stringify({}));
  assert.equal(none.code, 0);
  assert.match(none.log, /ALLOW error: no transcript_path/);
  const missing = run(JSON.stringify({ transcript_path: join(testTemp('nova-reply-guard-'), 'gone.jsonl') }));
  assert.equal(missing.code, 0);
  assert.match(missing.log, /ALLOW error: unreadable transcript/);
  const empty = run(null, { recs: [] });
  assert.equal(empty.code, 0);
});

test('an allowed turn exits 0 with nothing on stderr', () => {
  const r = run(null, { recs: [tg('status?'), says('Fine.'), tool(REPLY)] });
  assert.equal(r.code, 0);
  assert.equal(r.err, '');
  assert.match(r.log, /ALLOW tgIdx=0\/3 emittedText=true sentToTelegram=true/);
});
