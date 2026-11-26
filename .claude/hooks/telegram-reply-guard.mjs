#!/usr/bin/env node
// telegram-reply-guard.mjs: Claude Code Stop hook.
//
// Purpose: the assistant cannot answer a Telegram message as transcript text without sending it.
// The owner reads only Telegram; transcript text never reaches them. If a Telegram-triggered turn
// ends with a written answer but no `reply`/`edit_message` tool call, this hook blocks the stop and
// feeds the model a reminder to send it for real.
//
// Wiring (.claude/settings.json, Stop):
//   { "matcher": "", "hooks": [ { "type": "command",
//     "command": "node \"$CLAUDE_PROJECT_DIR/.claude/hooks/telegram-reply-guard.mjs\"" } ] }
//
// Contract (Claude Code hooks): input JSON arrives on stdin with
//   { transcript_path, stop_hook_active, session_id, cwd, ... }
// Exit 0 = allow the stop. Exit 2 + stderr = block the stop; stderr is fed back to the model.
//
// Detection (blocks only when all hold):
//   1. The transcript holds a Telegram-triggered user message. The anchor is the most recent user
//      message carrying a `<channel source="...telegram...">` tag, found by scanning past any
//      later cron or system user messages: anchoring on the single latest user message would let a
//      queued cron move the anchor off the Telegram turn and stand the guard down.
//   2. After that message the assistant emitted a non-empty text block (an answer, not a pure
//      reaction or a silent dispatch).
//   3. No assistant tool_use after that message calls mcp__plugin_telegram_telegram__reply or
//      __edit_message. A `react` does not count: a reaction acknowledges, it does not answer.
//
// Loop safety: when stop_hook_active is already true, one continuation has been forced this turn,
// so the hook allows at once and can never trap the session.
//
// Every exit path appends one timestamped line to state/telegram-reply-guard.log (ignored by
// git). Errors fail open, since blocking on an internal error could trap the session, but they
// are logged, so a silently inert guard can be spotted.

import { readFileSync, appendFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, join } from 'node:path';

const IS_ENTRYPOINT =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

const STATE_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'state');
const LOG_PATH = process.env.NOVA_REPLY_GUARD_LOG || join(STATE_DIR, 'telegram-reply-guard.log');

export const BLOCK_MESSAGE =
  'BLOCK: The owner messaged you on Telegram and you wrote an answer, but you never called ' +
  'mcp__plugin_telegram_telegram__reply. Transcript text never reaches them; they see silence. ' +
  'Send your reply with the Telegram reply tool now.';

function logDecision(decision, detail) {
  try {
    mkdirSync(dirname(LOG_PATH), { recursive: true });
    appendFileSync(LOG_PATH, `${new Date().toISOString()} ${decision} ${detail}\n`);
  } catch { /* logging never breaks the hook */ }
}

// Records may be flat ({role,content}) or nested ({type,message:{role,content}}).
const msgOf = (rec) => ((rec && rec.message) ? rec.message : rec);
const roleOf = (rec) => { const m = msgOf(rec); return m && m.role; };
const contentOf = (rec) => { const m = msgOf(rec); return m && m.content; };

function textOf(rec) {
  const c = contentOf(rec);
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) {
    return c.filter((x) => x && x.type === 'text' && typeof x.text === 'string').map((x) => x.text).join('\n');
  }
  return '';
}

function isToolResult(rec) {
  const c = contentOf(rec);
  return Array.isArray(c) && c.some((x) => x && x.type === 'tool_result');
}

// Pure: the transcript's records in, { block, detail } out.
export function decide(recs) {
  let tgIdx = -1;
  for (let i = recs.length - 1; i >= 0; i--) {
    if (roleOf(recs[i]) === 'user' && !isToolResult(recs[i])
        && /<channel\b[^>]*\bsource="[^"]*telegram/.test(textOf(recs[i]))) { tgIdx = i; break; }
  }
  if (tgIdx === -1) return { block: false, detail: 'no telegram message in transcript' };

  // The assistant's activity from the Telegram message to the end (spans later cron turns).
  let emittedText = false;
  let sentToTelegram = false;
  for (let i = tgIdx + 1; i < recs.length; i++) {
    if (roleOf(recs[i]) !== 'assistant') continue;
    const c = contentOf(recs[i]);
    if (!Array.isArray(c)) continue;
    for (const x of c) {
      if (x && x.type === 'text' && typeof x.text === 'string' && x.text.trim()) emittedText = true;
      if (x && x.type === 'tool_use' && typeof x.name === 'string'
          && /^mcp__plugin_telegram_telegram__(reply|edit_message)\b/.test(x.name)) sentToTelegram = true;
    }
  }
  if (emittedText && !sentToTelegram) return { block: true, detail: `tgIdx=${tgIdx}/${recs.length} text-without-reply` };
  return { block: false, detail: `tgIdx=${tgIdx}/${recs.length} emittedText=${emittedText} sentToTelegram=${sentToTelegram}` };
}

function main() {
  let input;
  try { input = JSON.parse(readFileSync(0, 'utf8')); }
  catch { logDecision('ALLOW', 'error: unparseable stdin'); return 0; }
  if (!input || typeof input !== 'object') { logDecision('ALLOW', 'error: stdin is not an object'); return 0; }

  // Never block twice on the same turn.
  if (input.stop_hook_active === true) { logDecision('ALLOW', 'loop-guard: stop_hook_active'); return 0; }

  const tpath = input.transcript_path;
  if (!tpath) { logDecision('ALLOW', 'error: no transcript_path'); return 0; }

  let recs = [];
  try {
    recs = readFileSync(tpath, 'utf8').split(/\r?\n/).filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter(Boolean);
  } catch { logDecision('ALLOW', 'error: unreadable transcript'); return 0; }
  if (!recs.length) { logDecision('ALLOW', 'error: empty transcript'); return 0; }

  const d = decide(recs);
  if (d.block) {
    logDecision('BLOCK', d.detail);
    process.stderr.write(BLOCK_MESSAGE);
    return 2;
  }
  logDecision('ALLOW', d.detail);
  return 0;
}

if (IS_ENTRYPOINT) {
  let code = 0;
  try { code = main(); } catch (err) { logDecision('ALLOW', `error: ${err && err.message ? err.message : err}`); code = 0; }
  process.exit(code);
}
