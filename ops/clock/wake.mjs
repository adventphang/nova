// wake.mjs: how the host wakes Nova: a cross-session message to the session's inbox socket first, a line typed into
// its pane when that fails.
//
// The inbox. The session-stamp hook (.claude/hooks/session-stamp.mjs) records the session's socket, and its token when
// there is one, in state/session/inbox.json from the variables Claude Code gives its hooks
// (CLAUDE_CODE_MESSAGING_SOCKET, and CLAUDE_CODE_MESSAGING_TOKEN). The host believes that record only for the session
// it watches: its socket must be the one the registry entry names, or, when the entry names none, the record must be
// newer than the process. On Windows the socket is a named pipe and carries a token: the first line must be the auth
// frame or nothing is delivered. On Linux it is a Unix socket with no token, and no auth frame is sent:
//   {"type":"auth","token":"<token>"}                (only when a token is recorded)
//   {"type":"user","message":{"role":"user","content":"<text>"},"priority":"next","msg_id":"<uuid>","from":"nova-host"}
// A connection the session closes before settleMs is a refusal. A message arrives as a peer turn, which the turn
// classifier never takes for the owner; an idle session starts a turn on it and a busy one reads it between tool calls.
//
// The fallback. A line typed into the `nova` pane, led by [nova-job:<name>] or [nova-oneshot:<name>], which the
// classifier takes for cron, never for the owner. It is typed only into a pane the session's process runs under, only
// when its input row is empty (so a draft of the owner's is never added to or sent), and Enter goes only once the row
// reads exactly the line; otherwise the line is taken back off with BSpace and nothing is submitted.
//
// Every text, either form, is checked before it goes: if the classifier would take it for the owner in any shape a
// peer, typed or queued line can take, it is refused (`would-be-owner`). The host never sends text it did not compose
// itself from its own templates and the job prompts.
//
// Exports: readInbox(file, entry, now), sendInbox(opts), typeLine(io, line), neverOwner(text), normPipe(s), inputRow
// (from restart.mjs).
//
// Node built-ins only, and Nova's own modules. British English in prose and logs; American English in identifiers.

import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inputRow } from './restart.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const { classifyRecord } = await import(pathToFileURL(join(REPO, 'state', 'hooks', 'memory-turns.mjs')).href);

export { inputRow };

const PIPE = /^\\\\\.\\pipe\\[A-Za-z0-9._\\-]{1,200}$/;
const UNIX_SOCKET = /^\/(?!\/)[A-Za-z0-9._\/-]{1,250}$/;
const TOKEN = /^[A-Za-z0-9._~+/=-]{8,512}$/;
const MIN = 60 * 1000;
const ECHO_WAIT_MS = 3000;
const ECHO_POLL_MS = 200;

// The socket a value names, or null: a Windows named pipe, or an absolute Unix socket path. Claude Code may record it
// with a "uds:" lead.
export function normPipe(s) {
  if (typeof s !== 'string') return null;
  const p = s.replace(/^uds:/, '');
  if (PIPE.test(p)) return p;
  return process.platform !== 'win32' && UNIX_SOCKET.test(p) && !p.includes('/../') ? p : null;
}

// The inbox record, when it is the watched session's: { ok, pipe, token } or { ok: false, why }. token is null when
// none is recorded.
export function readInbox(file, entry, now) {
  let j;
  try { j = JSON.parse(readFileSync(file, 'utf8')); } catch { return { ok: false, why: 'no-inbox' }; }
  if (!j || typeof j !== 'object') return { ok: false, why: 'no-inbox' };
  const pipe = normPipe(j.socket);
  if (!pipe) return { ok: false, why: 'bad-socket' };
  if (j.token !== undefined && j.token !== null && (typeof j.token !== 'string' || !TOKEN.test(j.token))) return { ok: false, why: 'bad-token' };
  if (PIPE.test(pipe) && typeof j.token !== 'string') return { ok: false, why: 'bad-token' };
  if (!entry) return { ok: false, why: 'no-session' };
  const theirs = normPipe(entry.socket);
  if (theirs) {
    const same = PIPE.test(pipe) ? theirs.toLowerCase() === pipe.toLowerCase() : theirs === pipe;
    if (!same) return { ok: false, why: 'stale-inbox' };
  } else if (!(Number.isFinite(j.at) && Number.isFinite(entry.startedAt) && j.at >= entry.startedAt - MIN && j.at <= now + MIN)) {
    return { ok: false, why: 'stale-inbox' };
  }
  return { ok: true, pipe, token: typeof j.token === 'string' ? j.token : null };
}

// Whether the classifier would take this text for the owner in any shape a peer message, a typed line or a queued one
// can take in the transcript. True means it never would.
export function neverOwner(text) {
  const shapes = [
    { type: 'user', message: { role: 'user', content: text }, origin: { kind: 'peer' }, isMeta: true, promptSource: 'system' },
    { type: 'user', message: { role: 'user', content: text }, origin: { kind: 'peer' } },
    { type: 'user', message: { role: 'user', content: text }, origin: { kind: 'human' }, promptSource: 'typed', turnOrigin: 'human' },
    { type: 'user', message: { role: 'user', content: text }, origin: { kind: 'human' } },
    { type: 'user', message: { role: 'user', content: text } },
    { type: 'attachment', attachment: { type: 'queued_command', prompt: text, origin: { kind: 'human' } } },
  ];
  return shapes.every((rec) => { const t = classifyRecord(rec); return !t || t.authenticated !== true; });
}

// One message to the inbox. Resolves { ok } or { ok: false, why } and never throws.
export function sendInbox({ pipe, token, text, settleMs = 1500, connectMs = 5000 }) {
  if (!neverOwner(text)) return Promise.resolve({ ok: false, why: 'would-be-owner' });
  const frames = [
    ...(token ? [{ type: 'auth', token }] : []),
    { type: 'user', message: { role: 'user', content: text }, priority: 'next', msg_id: randomUUID(), from: 'nova-host' },
  ];
  return new Promise((done) => {
    let finished = false;
    let settle = null;
    let sock = null;
    const finish = (r) => {
      if (finished) return;
      finished = true;
      clearTimeout(connTimer);
      clearTimeout(settle);
      try { sock.destroy(); } catch { /* gone */ }
      done(r);
    };
    const connTimer = setTimeout(() => finish({ ok: false, why: 'connect-timeout' }), connectMs);
    try { sock = connect(pipe); } catch { finish({ ok: false, why: 'connect-failed' }); return; }
    sock.on('connect', () => {
      clearTimeout(connTimer);
      sock.write(`${frames.map((f) => JSON.stringify(f)).join('\n')}\n`, (err) => {
        if (err) { finish({ ok: false, why: 'write-failed' }); return; }
        settle = setTimeout(() => { try { sock.end(); } catch { /* gone */ } finish({ ok: true }); }, settleMs);
      });
    });
    sock.on('data', () => { /* nothing is expected back */ });
    sock.on('close', () => finish({ ok: false, why: 'refused' }));
    sock.on('error', (e) => finish({ ok: false, why: e && e.code === 'ENOENT' ? 'no-socket' : 'socket-error' }));
  });
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// Types one line into the pane and submits it, only when the input row is empty and then reads exactly the line.
// io: { capture() -> pane text | null, keys(args) -> ok }. Resolves { ok } or { ok: false, why }.
export async function typeLine(io, line) {
  if (typeof line !== 'string' || !line || /[\r\n]/.test(line) || !neverOwner(line)) return { ok: false, why: 'would-be-owner' };
  const before = inputRow(io.capture());
  if (before === null) return { ok: false, why: 'no-input-row' };
  if (before !== '') return { ok: false, why: 'input-busy' };
  if (!io.keys(['-l', line])) return { ok: false, why: 'keys-failed' };
  const deadline = Date.now() + ECHO_WAIT_MS;
  for (;;) {
    if (inputRow(io.capture()) === line) break;
    if (Date.now() >= deadline) {
      let back = true;
      for (let i = 0; i < line.length; i++) back = io.keys(['BSpace']) && back;
      return { ok: false, why: back ? 'echo-mismatch' : 'keys-failed' };
    }
    await sleep(ECHO_POLL_MS);
  }
  return io.keys(['Enter']) ? { ok: true } : { ok: false, why: 'keys-failed' };
}
