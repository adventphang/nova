#!/usr/bin/env node
// session-stamp.mjs: Claude Code hook: records whether Nova's session is busy or idle, and when it last made progress,
// for the host's watchdog (ops/clock/watchdog.mjs).
//
// Wired in .claude/settings.json on UserPromptSubmit, PreToolUse, PostToolUse, PostToolUseFailure, Stop, StopFailure,
// SubagentStop, SessionStart, SessionEnd, and Notification for the idle prompt only. Each event rewrites one small
// file, state/session/stamps/<session id>.json:
//   { sessionId, live, state: busy | idle | ended, since, lastProgressAt, lastEvent, at, startedAt }
// live is true only when the session's environment has NOVA_LIVE=1, which only the launcher's launch command sets
// (ops/launcher.mjs). Only that session is Nova: the host's watchdog, the launcher and the wake count no other, so a
// `claude` the owner starts in the repo by hand, the installer, or a `claude -p` is never woken or taken for her.
//   UserPromptSubmit, PreToolUse, PostToolUse, PostToolUseFailure
//                                               busy, and progress
//   Stop, StopFailure                           idle, and progress (StopFailure comes instead of Stop when an API
//                                               error, such as a rate limit or an overload, ended the turn)
//   Notification idle_prompt                    idle, not progress: she is waiting at her prompt, as after a turn
//                                               the owner interrupted with Esc (Stop does not fire then). Every other
//                                               notification, a permission prompt included, changes nothing: a turn
//                                               waiting on an answer is still busy
//   SessionStart                                idle (except after a compaction, which can come mid-turn), and progress
//   SessionEnd                                  ended
//   SubagentStop, and any event a subagent's own tool call raises (it carries agent_id)
//                                               progress only: a background agent working after her turn has ended
//                                               does not make her busy, and its work still counts as progress
// It holds no text from the event: no prompt, no tool input, no transcript path. Only the session id, the event
// name and times.
//
// The inbox. Claude Code gives its hooks the session's cross-session inbox: CLAUDE_CODE_MESSAGING_SOCKET and, on
// Windows, CLAUDE_CODE_MESSAGING_TOKEN (a Linux socket carries none). For the live session only, when the socket is
// set, the hook keeps
// state/session/inbox.json { v, sessionId, socket, token?, at } up to date for the host's wake (ops/clock/wake.mjs): it
// writes it on SessionStart, and on any other event of the session's own whose socket, token or session differs from
// the one recorded; on SessionEnd it removes the record when it is this session's. The token is recorded only when
// present, never printed, and the file is gitignored and denied to the Edit tool. The host believes the record only
// for the session it watches.
//
// It never blocks or slows a turn: it prints nothing (UserPromptSubmit output would join her context), always exits
// 0, and gives up silently on anything it does not expect. A stamp made read-only is made writable again first; one
// it still cannot write (a deny entry on the file or the stamps folder, say) is left as it is, and the host, which
// tries a real write of its own each tick, counts it as no stamp. A session id that is not a plain id writes nothing.
// SessionStart also removes stamps untouched for 7 days.
//
// Overrides for tests: NOVA_SESSION_STAMP_DIR (the stamps folder; the inbox record goes beside it, as inbox.json),
// NOVA_SESSION_INBOX_FILE (the inbox record itself).
//
// Node built-ins only. British English in prose; American English in identifiers.

import { readFileSync, writeFileSync, renameSync, mkdirSync, readdirSync, statSync, unlinkSync, chmodSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DIR = process.env.NOVA_SESSION_STAMP_DIR || join(REPO, 'state', 'session', 'stamps');
// Beside the stamps folder, so a test that moves the stamps never writes the real record.
const INBOX = process.env.NOVA_SESSION_INBOX_FILE || join(dirname(DIR), 'inbox.json');
// A Windows named pipe, or an absolute Unix socket path; either may carry a "uds:" lead.
const SOCKET = /^(uds:)?(?:\\\\\.\\pipe\\[A-Za-z0-9._\\-]{1,200}|\/(?!\/)[A-Za-z0-9._\/-]{1,250})$/;
const TOKEN = /^[A-Za-z0-9._~+\/=-]{8,512}$/;
const SESSION_ID = /^[A-Za-z0-9-]{1,80}$/;
const PRUNE_MS = 7 * 24 * 60 * 60 * 1000;

const LIVE = process.env.NOVA_LIVE === '1';
const BUSY = new Set(['UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure']);

function readStdin() {
  try { return readFileSync(0, 'utf8'); } catch { return ''; }
}

function prune(now) {
  let names = [];
  try { names = readdirSync(DIR).filter((f) => f.endsWith('.json')); } catch { return; }
  for (const f of names) {
    try { if (now - statSync(join(DIR, f)).mtimeMs > PRUNE_MS) unlinkSync(join(DIR, f)); } catch { /* skipped */ }
  }
}

// The inbox record, kept current. Anything it does not expect leaves the record as it was.
function recordInbox(sessionId, event, now) {
  const socket = process.env.CLAUDE_CODE_MESSAGING_SOCKET;
  const token = process.env.CLAUDE_CODE_MESSAGING_TOKEN;
  if (typeof socket !== 'string' || !SOCKET.test(socket) || socket.includes('/../')) return;
  const hasToken = typeof token === 'string' && token !== '';
  if (hasToken && !TOKEN.test(token)) return;
  let prev = null;
  try { prev = JSON.parse(readFileSync(INBOX, 'utf8')); } catch { /* none yet */ }
  if (event === 'SessionEnd') {
    if (prev && prev.socket === socket && prev.sessionId === sessionId) { try { unlinkSync(INBOX); } catch { /* gone */ } }
    return;
  }
  if (event !== 'SessionStart' && prev && prev.socket === socket && prev.sessionId === sessionId && (prev.token ?? null) === (hasToken ? token : null)) return;
  mkdirSync(dirname(INBOX), { recursive: true });
  const tmp = `${INBOX}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ v: 1, sessionId, socket, ...(hasToken ? { token } : {}), at: now }));
  try { renameSync(tmp, INBOX); } catch { try { unlinkSync(tmp); } catch { /* gone */ } }
}

function main() {
  let input;
  try { input = JSON.parse(readStdin()); } catch { return; }
  if (!input || typeof input !== 'object') return;
  const sessionId = input.session_id;
  const event = input.hook_event_name;
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId) || typeof event !== 'string') return;

  const now = Date.now();
  const path = join(DIR, `${sessionId}.json`);
  let prev = null;
  try { prev = JSON.parse(readFileSync(path, 'utf8')); } catch { /* first event of this session */ }
  const prevState = prev && typeof prev.state === 'string' ? prev.state : 'idle';

  const fromAgent = typeof input.agent_id === 'string' && input.agent_id !== '';
  const idlePrompt = event === 'Notification' && input.notification_type === 'idle_prompt';
  if (event === 'Notification' && (!idlePrompt || fromAgent)) return;
  let state = prevState;
  if (fromAgent || event === 'SubagentStop') state = prevState;
  else if (BUSY.has(event)) state = 'busy';
  else if (event === 'Stop' || event === 'StopFailure' || idlePrompt) state = 'idle';
  else if (event === 'SessionStart') state = input.source === 'compact' ? prevState : 'idle';
  else if (event === 'SessionEnd') state = 'ended';
  else return;

  const stamp = {
    sessionId,
    live: LIVE,
    state,
    since: state === prevState && prev && Number.isFinite(prev.since) ? prev.since : now,
    lastProgressAt: (event === 'SessionEnd' || idlePrompt) && prev && Number.isFinite(prev.lastProgressAt) ? prev.lastProgressAt : now,
    lastEvent: event,
    at: now,
    startedAt: prev && Number.isFinite(prev.startedAt) ? prev.startedAt : now,
  };
  mkdirSync(DIR, { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(stamp));
  try { renameSync(tmp, path); } catch {
    // The host may be reading the file at this moment, or the stamp has been made read-only: clear that, then one
    // more rename, then one plain write. A stamp that stays unwritable is the host's to report, not the hook's.
    try { chmodSync(path, 0o666); } catch { /* not there, or not ours to change */ }
    try { renameSync(tmp, path); } catch {
      try { writeFileSync(path, JSON.stringify(stamp)); } catch { /* given up */ }
    } finally { try { unlinkSync(tmp); } catch { /* gone */ } }
  }
  if (event === 'SessionStart') prune(now);
  if (!fromAgent && LIVE) recordInbox(sessionId, event, now);
}

try { main(); } catch { /* never in the session's way */ }
process.exit(0);
