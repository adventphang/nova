#!/usr/bin/env node
// restart-request.mjs: Nova's half of a restart: writes the restart request the host acts on.
//
// Nova runs it after the owner tells her to restart (Telegram or the Claude app) and after she has written her session
// handover. It is the one writer of state/session/restart-request.json:
//   { v: 1, id, quote, sessionId, requestedAt }
// quote is the whole of the owner's message, verbatim; sessionId is the session's own (CLAUDE_CODE_SESSION_ID), so the
// host reads the transcript the message is in. Before writing, it runs the host's own checks (ops/clock/restart.mjs
// checkQuote) and refuses with the same reason codes, so a request the host would refuse is never written. The host
// checks again, independently, on its next tick; this helper's answer is advice, the host's is the decision.
//
// It refuses when:
//   no-handover        the handover (node ops/platform.mjs info prints handoverPath) is missing or older than
//                      handoverMaxAgeMinutes: write it first, as /reboot says
//   pending            a request is already waiting for the host
//   malformed, no-restart-word, unanchored, not-an-order, anchor-stale, anchor-used, anchor-undated
//                      as the host would (ops/clock/restart.mjs); not-an-order means the message is not a plain
//                      order to restart (a "not", a wait, a question, something else restarted): ask the owner to
//                      say "restart", and quote that
//
// Usage (from the repo root):
//   node ops/clock/restart-request.mjs --quote-file <file>     the file holds the message, verbatim (preferred: no
//                                                             shell quoting can change it)
//   node ops/clock/restart-request.mjs --quote "<the message>"
// Output: one JSON line {outcome: 'requested', id} or {outcome: 'refused', reason}; exit 0 or 1. It never prints the
// quote. After 'requested', read state/session/restart-result.json once the host's next tick has passed (about a
// minute): an outcome 'refused' with alerted: false means the host kept that refusal from the owner, so tell them its
// reason yourself.
//
// Overrides for tests, each only with NOVA_LAUNCHER_STATE (whose host-state.json it reads for the last anchor):
// NOVA_HOST_CONFIG, NOVA_HOST_SESSION_DIR, NOVA_HOST_TRANSCRIPT_DIR.
//
// Node built-ins only, and Nova's own modules. British English in prose; American English in identifiers.

import { readFileSync, writeFileSync, renameSync, mkdirSync, statSync, unlinkSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkQuote } from './restart.mjs';
import { handoverPath, transcriptDirFor } from '../platform.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..');
const env = process.env;
const MIN = 60 * 1000;

const print = (o) => process.stdout.write(`${JSON.stringify(o)}\n`);

function main() {
  for (const k of ['NOVA_HOST_CONFIG', 'NOVA_HOST_SESSION_DIR', 'NOVA_HOST_TRANSCRIPT_DIR']) {
    if (env[k] && !env.NOVA_LAUNCHER_STATE) { print({ outcome: 'refused', reason: 'bad-arguments', problem: `${k} is for a test state folder only` }); return 1; }
  }
  const args = process.argv.slice(2);
  let quote = null;
  try {
    if (args.length !== 2) throw new Error('one of --quote-file <file> or --quote <text>');
    if (args[0] === '--quote-file') quote = readFileSync(args[1], 'utf8').replace(/^﻿/, '').replace(/\r\n/g, '\n').trim();
    else if (args[0] === '--quote') quote = args[1].trim();
    else throw new Error('one of --quote-file <file> or --quote <text>');
  } catch (e) { print({ outcome: 'refused', reason: 'bad-arguments', problem: e.message }); return 1; }

  const cfg = JSON.parse(readFileSync(env.NOVA_HOST_CONFIG || join(HERE, 'host.json'), 'utf8')).restart;
  const now = Date.now();
  const sessionDir = env.NOVA_HOST_SESSION_DIR || join(REPO, 'state', 'session');
  const path = join(sessionDir, 'restart-request.json');

  let handover = null;
  try { handover = statSync(handoverPath()); } catch { /* none */ }
  if (!handover || !handover.isFile() || now - handover.mtimeMs > cfg.handoverMaxAgeMinutes * MIN) { print({ outcome: 'refused', reason: 'no-handover' }); return 1; }

  try {
    const pending = JSON.parse(readFileSync(path, 'utf8'));
    if (pending && Number.isFinite(pending.requestedAt) && now - pending.requestedAt <= cfg.requestMaxAgeMinutes * MIN) { print({ outcome: 'refused', reason: 'pending' }); return 1; }
  } catch { /* none waiting, or one the host will discard */ }

  let lastAnchorAt = null;
  try {
    const hs = JSON.parse(readFileSync(join(env.NOVA_LAUNCHER_STATE || join(REPO, 'state', 'host'), 'host-state.json'), 'utf8'));
    if (hs && hs.restart && Number.isFinite(hs.restart.lastAnchorAt)) lastAnchorAt = hs.restart.lastAnchorAt;
  } catch { /* the host has not restarted the session yet */ }

  const sessionId = env.CLAUDE_CODE_SESSION_ID || null;
  const check = checkQuote({
    quote, transcriptDir: env.NOVA_HOST_TRANSCRIPT_DIR || transcriptDirFor(REPO), sessionIds: [sessionId], now, cfg, lastAnchorAt,
  });
  if (!check.ok) { print({ outcome: 'refused', reason: check.reason }); return 1; }

  const id = randomUUID();
  mkdirSync(sessionDir, { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ v: 1, id, quote, sessionId, requestedAt: now })}\n`);
  try { renameSync(tmp, path); } catch (e) { try { unlinkSync(tmp); } catch { /* gone */ } throw e; }
  print({ outcome: 'requested', id });
  return 0;
}

process.exit(main());
