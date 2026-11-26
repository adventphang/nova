// restart.mjs: a restart on the owner's word, the host's restart handler.
//
// The owner says "restart" on Telegram or in the Claude app. Nova writes her session handover, then a restart request
// quoting the owner's message (ops/clock/restart-request.mjs writes it: state/session/restart-request.json, never by
// hand). The host takes the request on its next tick and:
//   1. Checks the quote against the current transcript with the memory anchor code, imported from
//      state/hooks/memory-anchor.mjs (the one judge of the owner's authenticated turns is memory-turns.mjs behind it).
//      The quote must be the whole of one of the owner's authenticated turns, both ways at the anchor threshold, so a
//      "don't" can't be quoted away. That turn must be a plain order to restart (ordersRestart): short, no question
//      mark, no negation, deferral or retraction word anywhere, one clause that is only a restart word with a lead-in
//      such as "OK" or the assistant's name, and a tail such as the name, "now", "please" or a "to ..." purpose, and
//      every other clause made only of such words, thanks or a word of a merge ("Merged.", "the merge is in"). So
//      "don't restart yet", "why did the restart fail?", "Restart. Scratch that.", "Restart. Oops, wrong chat" and
//      "reboot the router" are refused. The turn must be under anchorMaxAgeMinutes old and later than the turn that
//      anchored the last restart, so one word restarts once. The request itself must be under requestMaxAgeMinutes
//      old, the session must be up, and it must be the one in the host's multiplexer pane. Anything else is refused
//      and nothing is typed. The owner gets one fixed-template message, at most once an hour for each reason, except
//      that a refusal of a fresh, unused word reaches them once for that word whatever the hour holds; the result says
//      whether they were told.
//   2. Waits while anything is in flight: a turn (stamp busy), any progress in the last quietSec (background agents),
//      a live busy marker (ops/clock/busy.mjs), a held consolidate or self-improve lock, or a screen asking for an
//      answer. Past waitMaxMinutes it gives up and tells the owner what held it.
//   3. Types `/exit` into the pane and looks at it, again for up to ECHO_WAIT_MS while the screen draws it: only when
//      the input row (the last prompt-marked row on screen; under it a command menu's marked entry, the last such row
//      inside the box above the menu) reads just `/exit` does it press Enter (one more Enter after exitEnterAgainSec
//      if the session is still up). Anything else there (a draft the owner typed while attached) gets the five
//      characters taken back off with BSpace, nothing is submitted, and the restart waits on 'input'. It then waits up
//      to exitTimeoutSec for the process to end. It never kills it: if it does not exit, the owner is told.
//   4. Relaunches through the launcher (ops/launcher.mjs). A launch that fails is the watchdog's outage from that
//      moment, with its usual alert, back-off and "back" message. A launcher that finds a session already started by
//      other hands (running-elsewhere, or a registered already-running) ends the restart as superseded.
//   5. Confirms: the new session's stamp goes idle after the launch (its boot turn ended; judged by the stamp's state
//      and since, not by whichever event wrote it last), and, with confirmTelegram while telegramPoller is enabled
//      (they switch on together), its Telegram poller runs under its process. Both: one "restarted" message. Not by
//      bootTimeoutMinutes (or Telegram not up telegramGraceMinutes after boot): one alert saying which.
// Every step goes to the host log, and the latest outcome to state/session/restart-result.json. No quote, transcript
// text or pane text leaves this module: only reason codes and times.
//
// A restart in flight read back from host-state.json (after a host restart, or between --once ticks) is resumed only
// when this host accepted it and has not ended it (its restart-accepted, restart-exit-sent and end lines in the host
// log, read by restartLedger), within its time from the owner's turn, and when its anchor is still the owner's
// authenticated order in the transcript (sanitizeRestart). So nothing written in the state folder can start one or run
// one twice. The anchor of the last restart is the later of the one kept there and the newest in the log's
// restart-accepted lines, and the hourly refusal limit (with the words already told of) is read from the log alone,
// so a rewritten or deleted host-state.json neither frees a used word nor silences a refusal.
//
// Held locks are judged here from the lock files themselves (present and written within lockLiveMinutes, or inside a
// declared quiet window), never by importing state/hooks/lock.mjs: the host runs as little of the session's code as
// it can.
//
// Exports: restartTick(state, obs, io), checkQuote(opts), ordersRestart(text, words), readRequest(dir),
// heldLocks(locks, now, roots, minutes), descends(table, pid, ancestor), anchorStillThere(dir, session, at, words),
// confirmsTelegram(cfg), restartLedger(logText), freshRestart(), sanitizeRestart(raw, now, cfg, anchorOk, ledger),
// inputRow(screen) (also the wake's fallback, ops/clock/wake.mjs), REFUSALS, FAILURES, BLOCKERS, LOCK_NAMES.
//
// Node built-ins only, and the memory modules named above. British English in prose and logs; American English in
// identifiers.

import { readFileSync, writeFileSync, renameSync, unlinkSync, statSync, mkdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, isAbsolute } from 'node:path';
import { transcriptReader, quoteScore, tokens, ANCHOR_THRESHOLD, LAG_WAIT_MS } from '../../state/hooks/memory-anchor.mjs';
import { readMarkers, NAME as MARKER_NAME } from './busy.mjs';
import { readConfig } from '../../state/hooks/nova-config.mjs';

const MIN = 60 * 1000;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REQUEST_ID = /^[0-9a-f-]{36}$/;
const MAX_REQUEST_BYTES = 16 * 1024;
const MAX_QUOTE_CHARS = 4000;
const QUIET_MAX_MS = 90 * MIN;
const EXIT = '/exit';
// A row of the pane that starts with a prompt mark, once its frame is taken off. Her input box is the last such row.
const PROMPT_ROW = /^[>❯›]\s?(.*)$/;
// A command menu's entry: a slash command, a gap, its description. A rule: a row of box-drawing characters only.
const MENU_ROW = /^\/\S+\s{2,}\S/;
const RULE_ROW = /^\s*[─-╿]+\s*$/;
// How long, and how often, the host looks for the typed /exit in her input row: her screen can take a moment to draw it.
const ECHO_WAIT_MS = 3000;
const ECHO_POLL_MS = 200;
// the owner hears of a refusal at most once an hour for each reason; every refusal is still logged. A refusal of a fresh,
// unused word of the owner's (one that could have restarted her) reaches them once for that word, whatever the hour holds.
const REFUSAL_ALERT_EVERY_MS = 60 * MIN;
const TOLD_TURNS_KEPT = 50;
const INPUT = Symbol('input');
// The log lines that end a restart this host accepted (end() writes restart-<outcome>; the host writes
// restart-dropped for one it would not resume).
const ENDS = Object.freeze(['restart-restarted', 'restart-incomplete', 'restart-failed', 'restart-gave-up', 'restart-superseded', 'restart-dropped']);

// What makes the owner's turn a plain order to restart her. A turn longer than ORDER_MAX_TOKENS, or with a question mark, is
// not one. NOT_ORDER words (and any word ending n't) anywhere in it mean it is not, or not yet: a negation, a
// deferral or a condition. One clause (split at . , ; : ! and new lines) must be ORDER_LEAD words, then the restart
// word itself, then ORDER_TAIL words, then optionally "to" and a purpose. Every other clause is another such order or
// holds only ORDER_ASIDE words: a closed list, so "Oops, wrong chat", "Leave it" or "Hmm" after the order undo it.
const ORDER_MAX_TOKENS = 12;
const NOT_ORDER = new Set(['not', 'no', 'never', 'dont', 'doesnt', 'didnt', 'wont', 'cant', 'shouldnt', 'mustnt', 'isnt',
  'until', 'till', 'later', 'tomorrow', 'tonight', 'wait', 'hold', 'stop', 'after', 'before', 'unless', 'once', 'when',
  'whenever', 'if', 'yet', 'first', 'but', 'cancel', 'nevermind', 'instead',
  // Taken back in the same message ("Restart Nova. Scratch that."), or only a maybe.
  'hang', 'scratch', 'ignore', 'disregard', 'forget', 'mind', 'kidding', 'joking', 'jk', 'nah', 'nope', 'nvm',
  'actually', 'abort', 'undo', 'maybe', 'perhaps', 'rather']);
// The assistant's own name (config/nova.json, and "nova") may lead or tail the order: "Nova, restart", "restart Nova".
const NAMES = (() => {
  const words = new Set(['nova']);
  let name = null;
  try { name = readConfig().assistantName; } catch { /* no config */ }
  if (typeof name === 'string') for (const t of tokens(name)) words.add(t);
  return [...words].flatMap((w) => [w, `${w}'s`]);
})();
const ORDER_LEAD = new Set(['ok', 'okay', 'right', 'alright', 'so', 'now', 'please', 'pls', 'hey', 'hi', 'yes',
  'yep', 'sure', 'go', 'ahead', 'and', 'then', 'do', 'just', ...NAMES]);
const ORDER_TAIL = new Set(['yourself', 'you', 'your', 'session', 'now', 'please', 'pls', 'asap',
  'again', 'then', 'thanks', 'thank', 'ty', 'right', 'away', 'immediately', ...NAMES]);
const ORDER_ASIDE = new Set([...ORDER_LEAD, ...ORDER_TAIL, 'cheers', 'ta', 'thx', 'merged', 'merge', 'the', 'is', 'in',
  'pr', 'landed', 'shipped']);

// Why a request was refused, why a restart failed, and what can hold one off: closed lists, for the templates.
export const REFUSALS = Object.freeze(['malformed', 'stale', 'no-restart-word', 'unanchored', 'not-an-order', 'anchor-stale',
  'anchor-used', 'anchor-undated', 'not-up', 'not-in-pane', 'in-progress']);
export const FAILURES = Object.freeze(['not-in-pane', 'not-exited', 'keys-failed']);
export const BLOCKERS = Object.freeze(['turn', 'activity', 'screen', 'input', 'not-up', 'marker', 'lock']);
export const LOCK_NAMES = Object.freeze(['consolidate', 'self-improve']);

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

export function freshRestart() {
  return { phase: null, lastAnchorAt: null, lastRestartAt: null, seen: [], refusalAlertedAt: {}, toldTurns: [] };
}

// A restart state read back from disk (a host restart, or each --once tick). Times are kept only when past, and a
// restart in flight only when it is waiting or confirming, within its time of both its acceptance and the owner's turn, on the
// last anchor; when ledger(id) shows this host accepted it with that very anchor and acceptance time and has not
// ended it (and, for waiting, has not typed /exit for it; for confirming, has); and when anchorOk(session, at) finds
// that anchor still in her transcript: an authenticated turn of the owner's, at that very time, ordering a restart. So a
// phase written into host-state.json without the owner's word behind it is dropped, a used word cannot be replayed, and one
// with it can only resume the restart they asked for. One caught mid-exit is dropped: the watchdog has her from there.
// The anchor of the last restart is the later of the one kept and the newest the host log shows it accepted, and the
// refusals the owner was last told of come from the log alone, so neither a lost nor a rewritten host-state.json frees a
// used word or silences a refusal. raw may be null (no host-state.json): the log's values still hold.
export function sanitizeRestart(raw, now, cfg, anchorOk = () => false, ledger = () => null) {
  const r = freshRestart();
  const past = (v) => (Number.isFinite(v) && v > 0 && v <= now ? v : null);
  const logged = past(ledger.lastAnchorAt);
  r.lastAnchorAt = logged;
  const told = ledger.refusalAlertedAt || {};
  for (const reason of REFUSALS) {
    const at = past(told[reason]);
    if (at !== null && now - at < REFUSAL_ALERT_EVERY_MS) r.refusalAlertedAt[reason] = at;
  }
  r.toldTurns = (Array.isArray(ledger.toldTurns) ? ledger.toldTurns : []).filter((t) => Number.isFinite(t) && t > 0).slice(-TOLD_TURNS_KEPT);
  if (!raw || typeof raw !== 'object') return r;
  const held = past(raw.lastAnchorAt);
  r.lastAnchorAt = held === null ? logged : logged === null ? held : Math.max(held, logged);
  r.lastRestartAt = past(raw.lastRestartAt);
  r.seen = Array.isArray(raw.seen) ? raw.seen.filter((s) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s)).slice(-20) : [];
  const rc = cfg && cfg.restart;
  if (!rc || !['waiting', 'confirming'].includes(raw.phase)) return r;
  const acceptedAt = past(raw.acceptedAt);
  const anchorAt = past(raw.anchorAt);
  const lifeMs = (rc.waitMaxMinutes + rc.bootTimeoutMinutes + rc.telegramGraceMinutes) * MIN + rc.exitTimeoutSec * 1000;
  if (typeof raw.id !== 'string' || !REQUEST_ID.test(raw.id) || acceptedAt === null || now - acceptedAt > lifeMs
    || anchorAt === null || anchorAt !== r.lastAnchorAt || typeof raw.anchorSession !== 'string' || !SESSION_ID.test(raw.anchorSession)
    || !Number.isInteger(raw.oldPid) || raw.oldPid <= 0) return r;
  // The owner's turn came before its acceptance (by at most the minute checkQuote allows for clocks), within anchorMaxAge.
  if (acceptedAt - anchorAt < -MIN || acceptedAt - anchorAt > rc.anchorMaxAgeMinutes * MIN || now - anchorAt > rc.anchorMaxAgeMinutes * MIN + lifeMs) return r;
  const led = ledger(raw.id);
  if (!led || led.ended || !led.accepted || led.accepted.anchorAt !== anchorAt || led.accepted.acceptedAt !== acceptedAt
    || led.exitSent !== (raw.phase === 'confirming')) return r;
  const kept = { phase: raw.phase, id: raw.id, acceptedAt, anchorAt, anchorSession: raw.anchorSession, oldPid: raw.oldPid, waitingOn: typeof raw.waitingOn === 'string' && raw.waitingOn.length <= 400 ? raw.waitingOn : null };
  if (raw.phase === 'confirming') {
    const exitSentAt = past(raw.exitSentAt);
    const launchedAt = past(raw.launchedAt);
    if (exitSentAt === null || launchedAt === null || exitSentAt < acceptedAt || launchedAt < exitSentAt) return r;
    Object.assign(kept, { exitSentAt, exitedAt: past(raw.exitedAt) ?? exitSentAt, launchedAt });
    if (past(raw.bootAt) !== null && raw.bootAt >= launchedAt) kept.bootAt = raw.bootAt;
    if (past(raw.telegramAt) !== null && raw.telegramAt >= launchedAt) kept.telegramAt = raw.telegramAt;
  }
  if (!anchorOk(raw.anchorSession, anchorAt)) return r;
  return Object.assign(r, kept);
}

// Whether her transcript still holds an authenticated turn of the owner's at exactly `at` that orders a restart.
export function anchorStillThere(transcriptDir, sessionId, at, words) {
  if (!SESSION_ID.test(String(sessionId))) return false;
  return transcriptReader()(join(transcriptDir, `${sessionId}.jsonl`)).some((t) => Date.parse(t.ts) === at && ordersRestart(t.text, words));
}

// What the host log says of each restart this host accepted: a function from a restart id to { accepted: { anchorAt,
// acceptedAt } | null, exitSent, ended }, or null when the log never names it. The function also carries lastAnchorAt
// (the newest anchor the host accepted), refusalAlertedAt ({ reason: when the owner was last told of that refusal }) and
// toldTurns (the times of the words of the owner's whose refusal they were told of).
export function restartLedger(logText) {
  const byId = new Map();
  let lastAnchorAt = null;
  const refusalAlertedAt = {};
  const toldTurns = [];
  for (const line of String(logText || '').split('\n')) {
    if (!line.includes('"restart-')) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (!r || r.source !== 'host') continue;
    if (r.event === 'restart-refused' && r.alerted === true && REFUSALS.includes(r.reason) && Number.isFinite(r.at)) {
      refusalAlertedAt[r.reason] = Math.max(refusalAlertedAt[r.reason] || 0, r.at);
      if (Number.isFinite(r.turnAt)) toldTurns.push(r.turnAt);
    }
    if (typeof r.id !== 'string' || !REQUEST_ID.test(r.id)) continue;
    if (r.event === 'restart-accepted' && Number.isFinite(r.anchorAt)) lastAnchorAt = Math.max(lastAnchorAt || 0, r.anchorAt);
    const rec = byId.get(r.id) || { accepted: null, exitSent: false, ended: false };
    if (r.event === 'restart-accepted' && Number.isFinite(r.anchorAt) && Number.isFinite(r.acceptedAt)) rec.accepted = { anchorAt: r.anchorAt, acceptedAt: r.acceptedAt };
    if (r.event === 'restart-exit-sent') rec.exitSent = true;
    if (ENDS.includes(r.event)) rec.ended = true;
    byId.set(r.id, rec);
  }
  return Object.assign((id) => byId.get(id) || null, { lastAnchorAt, refusalAlertedAt, toldTurns: toldTurns.slice(-TOLD_TURNS_KEPT) });
}

// ---------------------------------------------------------------------------
// The request, and the anchor
// ---------------------------------------------------------------------------

// The request file as it stands: null when there is none; else { sig, request } or { sig, problem }. sig is a hash
// of its bytes, by which a request the host could not remove is never taken twice.
export function readRequest(dir) {
  const path = join(dir, 'restart-request.json');
  let buf;
  try {
    const st = statSync(path);
    if (!st.isFile() || st.size > MAX_REQUEST_BYTES) return { sig: createHash('sha256').update(`${st.size}:${st.mtimeMs}:${st.isFile()}`).digest('hex'), problem: 'malformed' };
    buf = readFileSync(path);
  } catch (e) { return e && e.code === 'ENOENT' ? null : { sig: createHash('sha256').update(String(e && e.code)).digest('hex'), problem: 'malformed' }; }
  const sig = createHash('sha256').update(buf).digest('hex');
  let j = null;
  try { j = JSON.parse(buf.toString('utf8')); } catch { return { sig, problem: 'malformed' }; }
  if (!j || typeof j !== 'object' || j.v !== 1 || typeof j.id !== 'string' || !REQUEST_ID.test(j.id)
    || typeof j.quote !== 'string' || !j.quote.trim() || j.quote.length > MAX_QUOTE_CHARS || !Number.isFinite(j.requestedAt)) {
    return { sig, problem: 'malformed' };
  }
  return { sig, request: { id: j.id, quote: j.quote, requestedAt: j.requestedAt, sessionId: typeof j.sessionId === 'string' && SESSION_ID.test(j.sessionId) ? j.sessionId : null } };
}

function removeRequest(dir) {
  try { unlinkSync(join(dir, 'restart-request.json')); return true; } catch { return false; }
}

// Does the quote name a restart? Its words, matched by start (restart, restarting, reboot, relaunch).
function asksRestart(quote, words) {
  return tokens(quote).some((t) => words.some((w) => t.startsWith(w)));
}

// Is the text a plain order to restart her? See ORDER_MAX_TOKENS above for the rule.
export function ordersRestart(text, words) {
  if (typeof text !== 'string' || text.includes('?') || text.includes('\uFF1F')) return false;
  const all = tokens(text);
  if (!all.length || all.length > ORDER_MAX_TOKENS) return false;
  if (all.some((t) => NOT_ORDER.has(t) || t.endsWith("n't"))) return false;
  const isOrder = (t) => {
    let i = 0;
    while (i < t.length && ORDER_LEAD.has(t[i])) i++;
    if (i >= t.length || !words.includes(t[i])) return false;
    i++;
    while (i < t.length && ORDER_TAIL.has(t[i])) i++;
    return i === t.length || t[i] === 'to';
  };
  let order = false;
  for (const t of text.split(/[.,;:!\n]+/).map((clause) => tokens(clause)).filter((t) => t.length)) {
    if (isOrder(t)) order = true;
    else if (!t.every((w) => ORDER_ASIDE.has(w))) return false;
  }
  return order;
}

// The quote against the owner's authenticated turns in the given transcripts, re-read for up to waitMs (transcript writes
// lag). opts: { quote, transcriptDir, sessionIds, now, cfg (the restart block), lastAnchorAt, waitMs }.
// Returns { ok: true, anchorAt, sessionId } (the anchoring turn's own time, and whose transcript it is in) or
// { ok: false, reason, turnAt? } (turnAt: the time of the turn of the owner's the quote is the whole of, when one was found).
export function checkQuote(opts) {
  const { quote, transcriptDir, now, cfg } = opts;
  if (typeof quote !== 'string' || !quote.trim() || quote.length > MAX_QUOTE_CHARS) return { ok: false, reason: 'malformed' };
  if (!asksRestart(quote, cfg.words)) return { ok: false, reason: 'no-restart-word' };
  const readers = [...new Set((opts.sessionIds || []).filter((id) => typeof id === 'string' && SESSION_ID.test(id)))]
    .map((id) => ({ id, p: join(transcriptDir, `${id}.jsonl`), read: transcriptReader() }))
    .filter(({ p }) => { try { return statSync(p).isFile(); } catch { return false; } });
  const look = () => {
    const found = [];
    for (const { id, p, read } of readers) {
      for (const t of read(p)) {
        if (quoteScore(quote, t.text) >= ANCHOR_THRESHOLD && quoteScore(t.text, quote) >= ANCHOR_THRESHOLD) found.push({ id, ms: Date.parse(t.ts), order: ordersRestart(t.text, cfg.words) });
      }
    }
    if (!found.length) return null;
    // Both the owner's turn and the quote must be the order: a near-whole quote cannot add or drop the word that makes it one.
    const newest = (hs) => hs.filter((h) => Number.isFinite(h.ms) && h.ms <= now + MIN).sort((a, b) => b.ms - a.ms);
    const hits = ordersRestart(quote, cfg.words) ? found.filter((h) => h.order) : [];
    if (!hits.length) { const [h] = newest(found); return { ok: false, reason: 'not-an-order', ...(h ? { turnAt: h.ms } : {}) }; }
    const dated = newest(hits);
    if (!dated.length) return { ok: false, reason: 'anchor-undated' };
    const { id, ms: at } = dated[0];
    if (now - at > cfg.anchorMaxAgeMinutes * MIN) return { ok: false, reason: 'anchor-stale', turnAt: at };
    if (Number.isFinite(opts.lastAnchorAt) && at <= opts.lastAnchorAt) return { ok: false, reason: 'anchor-used', turnAt: at };
    return { ok: true, anchorAt: at, sessionId: id };
  };
  const wait = Math.min(Math.max(Number(opts.waitMs ?? LAG_WAIT_MS) || 0, 0), LAG_WAIT_MS);
  const deadline = Date.now() + wait;
  for (;;) {
    const r = look();
    if (r) return r;
    if (Date.now() >= deadline) return { ok: false, reason: 'unanchored' };
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
  }
}

// ---------------------------------------------------------------------------
// What holds a restart off
// ---------------------------------------------------------------------------

function expand(p, roots) {
  if (p.startsWith('~/')) return join(roots.home, p.slice(2));
  return isAbsolute(p) ? p : join(roots.repo, p);
}

// The heavy locks held now: a lock file that is there and was written within lockLiveMinutes (the longest lock.mjs
// keeps a silent holder live), or whose declared quiet window has not ended (at most 90 minutes from its last write).
// A lock that cannot be read is held. A time ahead of now is held: the safe side is to wait.
export function heldLocks(locks, now, roots, liveMinutes) {
  const held = [];
  for (const name of LOCK_NAMES) {
    if (typeof locks[name] !== 'string') continue;
    const path = expand(locks[name], roots);
    let st;
    try { st = statSync(path); } catch (e) { if (e && e.code === 'ENOENT') continue; held.push(name); continue; }
    if (now - st.mtimeMs < liveMinutes * MIN) { held.push(name); continue; }
    let quietUntil = null;
    try { quietUntil = Date.parse(JSON.parse(readFileSync(path, 'utf8')).quiet_until); } catch { /* no window */ }
    if (Number.isFinite(quietUntil) && quietUntil > now && quietUntil - st.mtimeMs <= QUIET_MAX_MS) held.push(name);
  }
  return held;
}

// Whether pid descends from ancestor in the process table (a few levels: claude under the pane's shell).
export function descends(table, pid, ancestor) {
  if (!Array.isArray(table) || !Number.isInteger(ancestor) || ancestor <= 0) return false;
  const byPid = new Map(table.map((p) => [Number(p.pid), p]));
  let cur = byPid.get(Number(pid));
  for (let depth = 0; depth < 8 && cur; depth++) {
    if (Number(cur.ppid) === ancestor) return true;
    cur = byPid.get(Number(cur.ppid));
  }
  return false;
}

// Whether the restart handler checks her Telegram link: only while the watchdog's own Telegram check is on, since both
// rest on the same process marker (telegramPoller).
export function confirmsTelegram(cfg) {
  return !!(cfg && cfg.restart && cfg.restart.confirmTelegram === true && cfg.telegramPoller && cfg.telegramPoller.enabled === true);
}

// Her Telegram poller: a process the table marks as the poller, under her process.
function telegramUnder(table, novaPid) {
  if (!Array.isArray(table)) return false;
  return table.some((p) => p.poller === true && (Number(p.ppid) === novaPid || descends(table, Number(p.pid), novaPid)));
}

function blockersNow(obs, io) {
  const { cfg, now } = io;
  const rc = cfg.restart;
  const out = [];
  if (obs.status !== 'up') out.push({ code: 'not-up' });
  const st = obs.stamp;
  if (!st || st.state !== 'idle') out.push({ code: 'turn' });
  else if (now - st.lastProgressAt < rc.quietSec * 1000) out.push({ code: 'activity' });
  if (obs.pane.asking) out.push({ code: 'screen' });
  const running = (pid) => !Array.isArray(obs.table) || obs.table.some((p) => Number(p.pid) === pid);
  for (const m of readMarkers(io.paths.busyDir, now, running)) if (m.live) out.push({ code: 'marker', name: m.name });
  for (const name of heldLocks(rc.locks, now, io.roots, rc.lockLiveMinutes)) out.push({ code: 'lock', name });
  return out;
}

const blockerKey = (bs) => bs.map((b) => (b.name ? `${b.code}:${b.name}` : b.code)).join(',');

// ---------------------------------------------------------------------------
// The handler, once a tick
// ---------------------------------------------------------------------------

function writeResult(io, result) {
  const path = join(io.paths.sessionDir, 'restart-result.json');
  try {
    mkdirSync(io.paths.sessionDir, { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ ...result, at: io.now })}\n`);
    renameSync(tmp, path);
  } catch { io.log('restart-result-unwritten'); }
}

function end(r, io, outcome, extra = {}) {
  io.log(`restart-${outcome}`, { id: r.id || null, ...extra });
  writeResult(io, { id: r.id || null, outcome, ...extra });
  r.phase = null;
  for (const k of ['id', 'acceptedAt', 'anchorAt', 'anchorSession', 'oldPid', 'waitingOn', 'exitSentAt', 'exitedAt', 'launchedAt', 'bootAt', 'telegramAt']) delete r[k];
}

// A refusal: always logged and written to the result; told to the owner at most once an hour for each reason, so request
// files written in bulk cannot flood the owner's chat. turnAt is the time of the turn of the owner's the request quotes, when one was
// found: if that word is fresh (under anchorMaxAgeMinutes old), unused (later than the last restart's anchor) and not
// yet told of, they are told whatever the hour holds, so the refusal of a restart they have just asked for reaches them. That
// is once for each word of the owner's, so bulk requests cannot flood the owner's chat that way either. The result says whether they
// was told, so Nova can tell them herself.
function refuse(r, io, reason, id, { alert = true, turnAt = null } = {}) {
  const told = r.refusalAlertedAt || {};
  const last = told[reason];
  const toldTurns = Array.isArray(r.toldTurns) ? r.toldTurns : [];
  const freshWord = Number.isFinite(turnAt) && turnAt <= io.now + MIN && io.now - turnAt <= io.cfg.restart.anchorMaxAgeMinutes * MIN
    && !(Number.isFinite(r.lastAnchorAt) && turnAt <= r.lastAnchorAt) && !toldTurns.includes(turnAt);
  const tell = alert && (freshWord || !(Number.isFinite(last) && last <= io.now && io.now - last < REFUSAL_ALERT_EVERY_MS));
  io.log('restart-refused', { reason, alerted: tell, at: io.now, ...(Number.isFinite(turnAt) ? { turnAt } : {}) });
  writeResult(io, { id, outcome: 'refused', reason, alerted: tell });
  if (!tell) return;
  io.alert('restart-refused', { reason });
  r.refusalAlertedAt = Object.fromEntries([...Object.entries(told).filter(([, at]) => io.now - at < REFUSAL_ALERT_EVERY_MS), [reason, io.now]]);
  if (Number.isFinite(turnAt)) r.toldTurns = [...toldTurns, turnAt].slice(-TOLD_TURNS_KEPT);
}

// A new request: verified now, or refused.
function takeRequest(r, obs, io) {
  const got = readRequest(io.paths.sessionDir);
  if (!got) return;
  if (r.seen.includes(got.sig)) return;
  r.seen = [...r.seen, got.sig].slice(-20);
  const removed = removeRequest(io.paths.sessionDir);
  io.log('restart-request-seen', { removed });
  if (got.problem) return refuse(r, io, 'malformed', null);
  const q = got.request;
  const { now, cfg } = io;
  if (r.phase) return refuse(r, io, 'in-progress', q.id, { alert: false });
  const quoted = (waitMs) => checkQuote({
    quote: q.quote, transcriptDir: io.paths.transcriptDir, sessionIds: [q.sessionId, obs.entry && obs.entry.sessionId],
    now, cfg: cfg.restart, lastAnchorAt: r.lastAnchorAt, waitMs,
  });
  const turnOf = (a) => (a.ok ? a.anchorAt : a.turnAt ?? null);
  // A stale request is still looked up, only to know whether it quotes a fresh word of the owner's (see refuse).
  if (!(q.requestedAt <= now + MIN) || now - q.requestedAt > cfg.restart.requestMaxAgeMinutes * MIN) return refuse(r, io, 'stale', q.id, { turnAt: turnOf(quoted(0)) });
  const anchor = quoted(LAG_WAIT_MS);
  if (!anchor.ok) return refuse(r, io, anchor.reason, q.id, { turnAt: turnOf(anchor) });
  if (obs.status !== 'up' || !obs.entry) return refuse(r, io, 'not-up', q.id, { turnAt: anchor.anchorAt });
  if (!descends(obs.table, obs.entry.pid, io.panePid())) return refuse(r, io, 'not-in-pane', q.id, { turnAt: anchor.anchorAt });
  // The anchor is spent at acceptance: a restart that then fails or gives up needs the owner's word again.
  r.lastAnchorAt = anchor.anchorAt;
  Object.assign(r, { phase: 'waiting', id: q.id, acceptedAt: now, anchorAt: anchor.anchorAt, anchorSession: anchor.sessionId, oldPid: obs.entry.pid, waitingOn: null });
  io.log('restart-accepted', { id: q.id, anchorAt: anchor.anchorAt, acceptedAt: now });
  writeResult(io, { id: q.id, outcome: 'accepted' });
}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// What her input row holds in a captured pane: the last row that starts with a prompt mark once its frame is taken off
// (a quoted "> ..." line in her output above it is not her input box). When that row is a command menu's marked entry
// ("\u276F /exit   Exit the REPL", under her input box), it is the last prompt-marked row inside the box above the menu,
// between its two rules; with no such box, null. null when no row is prompt-marked.
export function inputRow(screen) {
  if (typeof screen !== 'string') return null;
  const lines = screen.split('\n');
  const prompt = (l) => { const m = PROMPT_ROW.exec(l.replace(/[\u2500-\u257F|]/g, ' ').trim()); return m ? m[1].trim() : null; };
  const lastPrompt = (from, to) => { for (let i = to - 1; i >= from; i--) { const row = prompt(lines[i]); if (row !== null) return { i, row }; } return null; };
  const last = lastPrompt(0, lines.length);
  if (!last || !MENU_ROW.test(last.row)) return last ? last.row : null;
  const rules = [];
  for (let i = last.i - 1; i >= 0 && rules.length < 2; i--) if (RULE_ROW.test(lines[i])) rules.push(i);
  if (rules.length < 2) return null;
  const inBox = lastPrompt(rules[1] + 1, rules[0]);
  return inBox ? inBox.row : null;
}

// Whether her input row comes to read just /exit, looking again for up to ECHO_WAIT_MS: a capture taken before her
// screen has drawn the typed text shows the row as it was. Only an exact /exit counts; anything else is waited out.
async function exitShown(io) {
  const deadline = Date.now() + ECHO_WAIT_MS;
  for (;;) {
    if (inputRow(io.capture()) === EXIT) return true;
    if (Date.now() >= deadline) return false;
    await sleep(ECHO_POLL_MS);
  }
}

// Types /exit, waits for her process to end, and relaunches her. Returns INPUT when her input box held something
// else (the typed text is taken back off and nothing is submitted); otherwise the outcome is in r and the log.
async function exitAndRelaunch(state, r, obs, io) {
  const { cfg } = io;
  const rc = cfg.restart;
  const keysFailed = () => { io.alert('restart-failed', { reason: 'keys-failed' }); return end(r, io, 'failed', { reason: 'keys-failed' }); };
  if (!descends(obs.table, obs.entry.pid, io.panePid())) {
    io.alert('restart-failed', { reason: 'not-in-pane' });
    return end(r, io, 'failed', { reason: 'not-in-pane' });
  }
  if (!io.keys(['-l', EXIT])) return keysFailed();
  if (!(await exitShown(io))) {
    let back = true;
    for (let i = 0; i < EXIT.length; i++) back = io.keys(['BSpace']) && back;
    io.log('restart-input-not-clear', { takenBack: back });
    if (!back) return keysFailed();
    return INPUT;
  }
  if (!io.keys(['Enter'])) return keysFailed();
  r.phase = 'exiting';
  r.exitSentAt = io.now;
  io.log('restart-exit-sent', { id: r.id });
  const started = Date.now();
  let again = false;
  let gone = false;
  while (Date.now() - started < rc.exitTimeoutSec * 1000) {
    await sleep(Math.min(1000, rc.exitTimeoutSec * 250));
    if (!io.stillUp(r.oldPid)) { gone = true; break; }
    if (!again && Date.now() - started >= rc.exitEnterAgainSec * 1000) { again = true; io.keys(['Enter']); io.log('restart-exit-enter-again'); }
  }
  if (!gone) {
    io.alert('restart-failed', { reason: 'not-exited' });
    return end(r, io, 'failed', { reason: 'not-exited' });
  }
  r.exitedAt = io.clockNow();
  io.log('restart-exited', { afterSec: Math.round((Date.now() - started) / 1000) });
  io.save(state);
  const result = await io.launch();
  const outcome = result && typeof result.outcome === 'string' ? result.outcome : null;
  io.log('restart-launch', { outcome, ...(result && result.reason ? { reason: result.reason } : {}) });
  // Started by other hands while she was down (the owner by hand, or a launch outside this host): her boot may have ended
  // before the launcher returned, so the host claims nothing and the watchdog watches her as usual.
  if (outcome === 'running-elsewhere' || (outcome === 'already-running' && result.registered === true)) {
    state.nova.lastSeenAlive = io.clockNow();
    end(r, io, 'superseded', { by: outcome });
    return null;
  }
  if (outcome === 'launched') {
    r.phase = 'confirming';
    r.launchedAt = io.clockNow();
    state.nova.lastSeenAlive = r.launchedAt;
    writeResult(io, { id: r.id, outcome: 'relaunched' });
    return null;
  }
  // The watchdog takes it from here, as an outage from the exit: its alert, its back-off, its "back" message.
  end(r, io, 'failed', { reason: 'relaunch' });
  return io.afterLaunch(state, result);
}

function confirm(state, r, obs, io) {
  const { cfg, now } = io;
  const rc = cfg.restart;
  if (state.nova.outage) return end(r, io, 'superseded');
  const e = obs.entry;
  const fresh = !!e && (e.pid !== r.oldPid || (Number.isFinite(e.startedAt) && e.startedAt >= r.exitSentAt));
  const st = obs.stamp;
  // Boot is the state change: idle since after the launch. Her SessionStart stamp is idle from before it, and
  // since moves only when busy turns idle, so a later Notification, SubagentStop or tool event cannot hide it.
  if (fresh && !r.bootAt && st && st.state === 'idle' && Number.isFinite(st.since) && st.since > r.launchedAt) r.bootAt = now;
  const tg = confirmsTelegram(cfg);
  if (tg && fresh && !r.telegramAt && telegramUnder(obs.table, e.pid)) r.telegramAt = now;
  const telegramOk = !tg || !!r.telegramAt;
  if (r.bootAt && telegramOk) {
    io.alert('restarted', { from: r.exitSentAt, to: r.bootAt, telegram: tg ? true : null });
    r.lastRestartAt = r.bootAt;
    return end(r, io, 'restarted');
  }
  const bootLate = !r.bootAt && now - r.launchedAt >= rc.bootTimeoutMinutes * MIN;
  const telegramLate = !!r.bootAt && !telegramOk && now - r.bootAt >= rc.telegramGraceMinutes * MIN;
  if (bootLate || telegramLate) {
    const params = { from: r.launchedAt, boot: !!r.bootAt, telegram: tg ? !!r.telegramAt : null };
    io.alert('restart-incomplete', params);
    r.lastRestartAt = r.launchedAt;
    return end(r, io, 'incomplete', { boot: params.boot, telegram: params.telegram });
  }
  return null;
}

// One tick of the handler, after the watchdog's own. obs is the watchdog's observation plus { status, table }.
// io: { now, clockNow(), cfg, paths: { sessionDir, busyDir, transcriptDir }, roots: { repo, home }, log(event, extra),
//       alert(template, params), keys(args) -> ok, capture() -> pane text | null, panePid() -> pid | null,
//       stillUp(pid) -> bool, launch() -> result,
//       afterLaunch(state, result) -> { state, actions }, save(state) }.
// Returns null, having changed state in place; or, after a relaunch that failed, the watchdog's { state, actions }
// (afterLaunch), which the host takes as its state and applies.
export async function restartTick(state, obs, io) {
  const r = state.restart;
  takeRequest(r, obs, io);
  if (r.phase === 'waiting') {
    // The watchdog has her (an outage), or she is already another process: the restart they asked for is overtaken.
    if (state.nova.outage || (obs.entry && obs.entry.pid !== r.oldPid)) { end(r, io, 'superseded'); return null; }
    let bs = blockersNow(obs, io);
    if (!bs.length) {
      const out = await exitAndRelaunch(state, r, obs, io);
      if (out !== INPUT) return out || null;
      bs = [{ code: 'input' }];
    }
    const key = blockerKey(bs);
    if (key !== r.waitingOn) {
      r.waitingOn = key;
      io.log('restart-waiting', { on: bs.map((b) => b.code), names: bs.filter((b) => b.name).map((b) => b.name) });
      writeResult(io, { id: r.id, outcome: 'waiting', on: bs.map((b) => (b.name ? `${b.code}:${b.name}` : b.code)) });
    }
    if (io.now - r.acceptedAt >= io.cfg.restart.waitMaxMinutes * MIN) {
      io.alert('restart-gave-up', { from: r.acceptedAt, to: io.now, on: bs.map((b) => ({ code: b.code, ...(b.name && MARKER_NAME.test(b.name) ? { name: b.name } : {}) })) });
      end(r, io, 'gave-up', { on: bs.map((b) => b.code) });
    }
    return null;
  }
  if (r.phase === 'confirming') confirm(state, r, obs, io);
  return null;
}
