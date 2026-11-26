// live.mjs: which of Claude Code's sessions in the repo is Nova.
//
// Only the session the launcher starts is Nova: its launch command sets NOVA_LIVE=1, and the session-stamp hook
// (.claude/hooks/session-stamp.mjs) records `live` in each stamp from that variable. Any other `claude` in the repo
// (the installer, the owner looking around, a `claude -p`) stamps `live: false`, and the watchdog, the launcher's
// running-elsewhere check and the wake never count it.
//
// A registry entry is judged by its own stamp (state/session/stamps/<session id>.json): true when the stamp says live,
// false when it says otherwise, null when there is no stamp to read (none yet, or one the hook could not write). An
// entry whose stamp says false is never Nova. One with no readable stamp still counts, after every entry whose stamp
// says live: the safe side is to launch and wake nothing a second time.
//
// Exports: stampDirFor(repo, env), stampLive(stampDir, sessionId), novaEntries(entries, stampDir).
//
// Node built-ins only. British English in prose; American English in identifiers.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SESSION_ID = /^[A-Za-z0-9-]{1,80}$/;

export function stampDirFor(repo, env = process.env) {
  if (env.NOVA_SESSION_STAMP_DIR) return env.NOVA_SESSION_STAMP_DIR;
  return join(env.NOVA_HOST_SESSION_DIR || join(repo, 'state', 'session'), 'stamps');
}

export function stampLive(stampDir, sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_ID.test(sessionId)) return null;
  let s;
  try { s = JSON.parse(readFileSync(join(stampDir, `${sessionId}.json`), 'utf8')); } catch { return null; }
  if (!s || typeof s !== 'object' || typeof s.live !== 'boolean') return null;
  return s.live;
}

// The entries that may be Nova, the ones whose stamp says live first, each group newest first.
export function novaEntries(entries, stampDir) {
  const rank = (v) => (v === true ? 0 : 1);
  return entries
    .map((e) => ({ e, live: stampLive(stampDir, String(e.sessionId || '')) }))
    .filter((x) => x.live !== false)
    .sort((a, b) => rank(a.live) - rank(b.live) || Number(b.e.startedAt || 0) - Number(a.e.startedAt || 0))
    .map((x) => x.e);
}
