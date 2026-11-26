// alerts.mjs: what the host tells the owner, and how it reaches them.
//
// Every message is one of the fixed templates below, filled only with times, counts, job and busy-marker names that
// pass a strict name check, and reason codes from closed lists (the watchdog's, and the restart handler's in
// ops/clock/restart.mjs). No pane text, transcript text or file content ever reaches a message. Each message leads
// with "<assistant name> host:" (config/nova.json, else "Nova").
//
// Delivery is the Telegram Bot API's sendMessage, called directly with the bot token the Telegram plugin uses
// (<telegram state dir>/.env, key TELEGRAM_BOT_TOKEN, platform.telegramStateDir(); read when sending, never logged or
// printed), to the owner's chat id (state/hooks/nova-config.mjs ownerChatId). Sending does not disturb the plugin's
// poller. Every request is forced to IPv4, and each message is tried `attempts` times in a tick, then again on later
// ticks until it goes or `maxAgeHours` passes. A refusal from Telegram (a 4xx other than 429) is logged and the
// message dropped, since repeating it cannot help. With no owner chat id configured, nothing is sent and each message
// waits as for a missing token.
//
// Exports: render(template, params), queue(state, template, params, now), deliver(state, ctx), TEMPLATES.
// Overrides for tests: NOVA_HOST_TELEGRAM_API (a base URL on this machine only: localhost, 127.0.0.1 or [::1]),
// NOVA_HOST_TELEGRAM_ENV (the .env file), NOVA_OWNER_CHAT_ID (nova-config's own override), and, only with
// NOVA_LAUNCHER_STATE, NOVA_HOST_ASSISTANT_NAME (the name in a message).
//
// Node built-ins only, and Nova's own modules. British English in prose and logs; American English in identifiers.

import { readFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { REASONS, FAULTS, STUCK_REASONS } from './watchdog.mjs';
import { REFUSALS, FAILURES, BLOCKERS, LOCK_NAMES } from './restart.mjs';
import { ownerChatId, readConfig, mainRepoDir } from '../../state/hooks/nova-config.mjs';
import { attachHint, telegramStateDir } from '../platform.mjs';

const JOB_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SESSION = 'nova';
const ATTACH = `To look: ${attachHint(SESSION)}`;
// The assistant's name, as the owner chose it (a test world may set NOVA_HOST_ASSISTANT_NAME). Only a plain name is
// used in a message.
const NAME = (() => {
  let n = process.env.NOVA_LAUNCHER_STATE && process.env.NOVA_HOST_ASSISTANT_NAME ? process.env.NOVA_HOST_ASSISTANT_NAME : null;
  if (n === null) { try { n = readConfig().assistantName; } catch { /* no config */ } }
  return typeof n === 'string' && /^[\p{L}\p{N}][\p{L}\p{N} .'-]{0,39}$/u.test(n.trim()) ? n.trim() : 'Nova';
})();
const HOST = `${NAME} host:`;

const REASON_TEXT = Object.freeze({
  'unknown-screen': 'her start-up showed a screen the launcher does not know',
  'first-run-prompt': `her start-up stopped at a Claude Code first-run prompt only you can answer: open Claude Code in ${mainRepoDir()} once and accept it`,
  'dialog-mismatch': 'a start-up dialog did not match the one the launcher may answer',
  'dialog-not-selected': 'a start-up dialog had the wrong option highlighted',
  'dialog-persisted': 'a start-up dialog stayed up after its answer',
  'exited-during-start': 'Claude Code ended during start-up',
  'start-timeout': 'start-up took too long',
  'wake-unconfirmed': 'she came up but did not take the wake line',
  'mux-failed': 'the terminal multiplexer did not respond',
  'launcher-failed': 'the launcher failed',
  'waiting-at-screen': 'her terminal is showing a screen and she has not registered',
  'launcher-locked': 'the launcher\'s lock (state/host/launcher.lock) has kept every launch from starting',
});

const FAULT_TEXT = Object.freeze({
  'state-write': 'save its state (state/host/host-state.json)',
  'log-write': 'write its log (state/host/log.jsonl)',
  'beat-write': 'write its heartbeat (state/host/host.json)',
  tick: 'finish its checks',
});

// Why a restart request was refused, why a restart failed, and what held one off (ops/clock/restart.mjs).
const REFUSAL_TEXT = Object.freeze({
  malformed: 'the request could not be read',
  stale: 'the request was too old by the time the host saw it',
  'no-restart-word': 'the message it quotes does not ask for a restart',
  unanchored: 'it does not quote the whole of a message you sent her',
  'not-an-order': 'the message it quotes is not a plain order to restart her',
  'anchor-stale': 'the message it quotes is too old',
  'anchor-used': 'the message it quotes has already restarted her once',
  'anchor-undated': 'the message it quotes carries no time',
  'not-up': 'she is not up and settled',
  'not-in-pane': `she is not running in the host's terminal session (${SESSION}), so the host cannot type /exit to her`,
  'in-progress': 'a restart is already under way',
});

const FAILURE_TEXT = Object.freeze({
  'not-in-pane': `she is no longer running in the host's terminal session (${SESSION})`,
  'not-exited': 'she did not exit after /exit, so she is still running',
  'keys-failed': 'the terminal multiplexer did not take the keys',
});

function blockerText(b) {
  if (b.code === 'marker') return b.name ? `a ${b.name} run (busy marker)` : 'a busy marker';
  if (b.code === 'lock') return `the ${b.name} lock`;
  return { turn: 'her current turn', activity: 'background work in her session', screen: 'a question on her screen', input: 'text typed into her input box', 'not-up': 'her session to settle' }[b.code];
}

function fmt(ms) {
  return new Date(ms).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }).replace(',', '');
}

function dur(ms) {
  const m = Math.max(0, Math.round(ms / 60000));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d} days ${h % 24} h` : `${d} days`;
}

const span = (from, to) => (from === null ? `until ${fmt(to)} (since a time the host did not see)` : `from ${fmt(from)} to ${fmt(to)} (${dur(to - from)})`);

function missedText(missed, maxNames) {
  if (!missed.length) return 'No scheduled runs fell in the gap.';
  const shown = missed.slice(0, maxNames).map((m) => `${m.name} ×${m.count}`);
  const more = missed.length - shown.length;
  return `Runs that fell in the gap: ${shown.join(', ')}${more > 0 ? `, and ${more} more` : ''}.`;
}

export const TEMPLATES = Object.freeze({
  back: (p) => `${HOST} ${NAME} was down ${span(p.from, p.to)} and is back up.\n${missedText(p.missed, p.maxNames)}`,
  down: (p) => `${HOST} ${NAME} is down${p.from === null ? '' : ` since ${fmt(p.from)}`}, and the host could not bring her back: ${REASON_TEXT[p.reason]}.\n${ATTACH}`,
  stuck: (p) => (p.reason === 'stamp-unusable'
    ? `${HOST} ${NAME}'s activity record cannot be written, so since ${fmt(p.from)} the host cannot tell whether she is working. The host has left her running.\n${ATTACH}`
    : p.reason === 'no-stamp'
    ? `${HOST} ${NAME} has been up since ${fmt(p.from)} with no activity record, so the host cannot tell whether she is working. The host has left her running.\n${ATTACH}`
    : `${HOST} ${NAME} has been busy with no progress since ${fmt(p.from)}. The host has left her running.${p.asking ? ' Her screen is asking for an answer.' : ''}\n${ATTACH}`),
  moving: (p) => `${HOST} ${NAME} is moving again. She was stuck ${span(p.from, p.to)}.`,
  'still-waiting': (p) => `${HOST} ${NAME} is still not up, ${dur(p.to - p.from)} after the host first told you why: ${REASON_TEXT[p.reason]}. The host will not answer the screen or replace her session: it is waiting for you.\n${ATTACH}`,
  'telegram-down': (p) => `${HOST} ${NAME} is up, but her Telegram link has been down since ${fmt(p.from)}. Use the Claude app, or: ${attachHint(SESSION)}`,
  'poller-held': () => `${HOST} a Telegram poller an earlier session left behind would not end, so ${NAME} may have come up without her Telegram link. Use the Claude app, or: ${attachHint(SESSION)}`,
  'telegram-back': (p) => `${HOST} ${NAME}'s Telegram link is back. It was down ${span(p.from, p.to)}.`,
  hold: (p) => `${HOST} the watchdog is on hold until ${fmt(p.until)}. It will not relaunch ${NAME} before then.`,
  blind: (p) => `${HOST} the host has not been able to read the process table since ${fmt(p.from)}, so it cannot tell whether ${NAME} is running. It will not relaunch her while her registry entry says she is up.
${ATTACH}`,
  'blind-back': (p) => `${HOST} the host can read the process table again. It could not ${span(p.from, p.to)}.`,
  'host-fault': (p) => `${HOST} since ${fmt(p.from)} the host has not been able to ${p.reasons.map((r) => FAULT_TEXT[r]).join(', or ')}. ${p.reasons.includes('tick')
    ? `Its watch on ${NAME} may not be working.`
    : `It is still watching ${NAME} from memory and will still relaunch her, but a restart of the host would lose what it knows.`} The files are in state/host/ in ${NAME}'s folder.`,
  'restart-refused': (p) => `${HOST} a restart request was refused, so ${NAME} was not restarted: ${REFUSAL_TEXT[p.reason]}.`,
  'restart-gave-up': (p) => `${HOST} your restart was not done. From ${fmt(p.from)} to ${fmt(p.to)} it waited on ${p.on.map(blockerText).join(', ')}. ${NAME} is still running; ask again when that is clear.`,
  'restart-failed': (p) => `${HOST} your restart did not go through: ${FAILURE_TEXT[p.reason]}. The host has left her as she is.\n${ATTACH}`,
  restarted: (p) => `${HOST} ${NAME} restarted on your word. She was down from ${fmt(p.from)} to ${fmt(p.to)} (${dur(p.to - p.from)}); her boot finished${p.telegram === true ? ' and her Telegram link is up' : ', and the host did not check her Telegram link'}.`,
  'restart-incomplete': (p) => `${HOST} ${NAME} restarted on your word at ${fmt(p.from)}, but ${[!p.boot ? 'her boot has not finished' : null, p.telegram === false ? 'her Telegram link has not come up' : null].filter(Boolean).join(' and ')}.\n${ATTACH}`,
  'host-fault-back': (p) => `${HOST} the host's own files and checks are working again. They were failing ${span(p.from, p.to)}.`,
});

const isTime = (v) => Number.isFinite(v) && v > 0;

// Throws on anything a template does not take: a message is only ever built from checked values.
function check(template, p) {
  const t = TEMPLATES[template];
  if (!t) throw new Error(`unknown template ${template}`);
  const bad = (what) => { throw new Error(`template ${template}: bad ${what}`); };
  if ('from' in p && p.from !== null && !isTime(p.from)) bad('from');
  if (['stuck', 'telegram-down', 'moving', 'telegram-back', 'blind', 'blind-back', 'host-fault', 'host-fault-back'].includes(template) && !isTime(p.from)) bad('from');
  if (['back', 'moving', 'telegram-back', 'blind-back', 'host-fault-back', 'still-waiting'].includes(template) && !isTime(p.to)) bad('to');
  if (template === 'still-waiting' && (!isTime(p.from) || !REASONS.includes(p.reason))) bad('still-waiting');
  if (template === 'hold' && !isTime(p.until)) bad('until');
  if ('to' in p && !isTime(p.to)) bad('to');
  if ('until' in p && !isTime(p.until)) bad('until');
  if (template === 'down' && !REASONS.includes(p.reason)) bad('reason');
  if (template === 'stuck' && !STUCK_REASONS.includes(p.reason)) bad('reason');
  if ('asking' in p && typeof p.asking !== 'boolean') bad('asking');
  if (template === 'restart-refused' && !REFUSALS.includes(p.reason)) bad('reason');
  if (template === 'restart-failed' && !FAILURES.includes(p.reason)) bad('reason');
  if (['restart-gave-up', 'restarted'].includes(template) && (!isTime(p.from) || !isTime(p.to))) bad('times');
  if (template === 'restart-gave-up' && (!Array.isArray(p.on) || !p.on.length || !p.on.every((b) => b && BLOCKERS.includes(b.code)
    && (b.code === 'lock' ? LOCK_NAMES.includes(b.name) : b.name === undefined || (b.code === 'marker' && JOB_NAME.test(b.name)))))) bad('on');
  if (template === 'restarted' && p.telegram !== true && p.telegram !== null) bad('telegram');
  if (template === 'restart-incomplete' && (!isTime(p.from) || typeof p.boot !== 'boolean' || ![true, false, null].includes(p.telegram) || (p.boot && p.telegram !== false))) bad('incomplete');
  if (template === 'host-fault' && (!Array.isArray(p.reasons) || !p.reasons.length || !p.reasons.every((r) => FAULTS.includes(r)))) bad('reasons');
  if (template === 'back') {
    if (!Array.isArray(p.missed) || !p.missed.every((m) => m && JOB_NAME.test(m.name) && Number.isInteger(m.count) && m.count > 0)) bad('missed');
    if (!Number.isInteger(p.maxNames) || p.maxNames < 1) bad('maxNames');
  }
  return t;
}

export function render(template, params) {
  return check(template, params)(params);
}

// Puts a message in the state's outbox (checked now, so a bad one never waits there).
export function queue(state, template, params, now) {
  render(template, params);
  state.outbox.push({ id: randomUUID(), template, params, createdAt: now, attempts: 0, nextAt: now });
}

// ---------------------------------------------------------------------------
// The Bot API
// ---------------------------------------------------------------------------

export function apiBase(env) {
  const o = env.NOVA_HOST_TELEGRAM_API;
  if (!o) return 'https://api.telegram.org';
  let u;
  try { u = new URL(o); } catch { throw new Error('NOVA_HOST_TELEGRAM_API is not a URL'); }
  if (!['http:', 'https:'].includes(u.protocol) || !['localhost', '127.0.0.1', '[::1]'].includes(u.hostname)) {
    throw new Error('NOVA_HOST_TELEGRAM_API may only name this machine');
  }
  return u.origin;
}

function botToken(env) {
  const file = env.NOVA_HOST_TELEGRAM_ENV || join(telegramStateDir(env), '.env');
  let text = '';
  try { text = readFileSync(file, 'utf8'); } catch { return null; }
  const m = /^\s*TELEGRAM_BOT_TOKEN\s*=\s*["']?([^"'\s]+)["']?\s*$/m.exec(text);
  return m ? m[1] : null;
}

// One POST, forced to IPv4. Resolves { status, ok, retryAfter } or { error }.
function post(base, token, body, timeoutMs) {
  return new Promise((done) => {
    const u = new URL(`${base}/bot${token}/sendMessage`);
    const req = (u.protocol === 'https:' ? httpsRequest : httpRequest)(u, {
      method: 'POST', family: 4, timeout: timeoutMs,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
    }, (res) => {
      let data = '';
      res.setEncoding('utf8').on('data', (d) => { data += d; });
      res.on('end', () => {
        let j = null;
        try { j = JSON.parse(data); } catch { /* not JSON */ }
        done({ status: res.statusCode, ok: res.statusCode === 200 && !!j && j.ok === true, retryAfter: j && j.parameters && j.parameters.retry_after });
      });
    });
    req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    req.on('error', (e) => done({ error: (e && e.code) || 'request-failed' }));
    req.end(body);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Sends what is due in the outbox. ctx: { now, env, cfg (the alerts block), log(event, extra) }. Never throws.
export async function deliver(state, { now, env, cfg, log }) {
  const keep = [];
  for (const m of state.outbox) {
    if (m.nextAt > now) { keep.push(m); continue; }
    if (now - m.createdAt > cfg.maxAgeHours * 3600 * 1000) { log('alert-dropped', { template: m.template, attempts: m.attempts }); continue; }
    let text;
    try { text = render(m.template, m.params); } catch (e) { log('alert-dropped', { template: m.template, error: e.message }); continue; }
    let base;
    try { base = apiBase(env); } catch (e) { log('alert-failed', { template: m.template, error: e.message }); keep.push(m); continue; }
    const token = botToken(env);
    if (!token) { m.attempts += 1; m.nextAt = now + cfg.retryLaterSec * 1000; log('alert-failed', { template: m.template, error: 'no-token' }); keep.push(m); continue; }
    const chatId = ownerChatId(env);
    if (!chatId) { m.attempts += 1; m.nextAt = now + cfg.retryLaterSec * 1000; log('alert-failed', { template: m.template, error: 'no-chat-id' }); keep.push(m); continue; }
    const body = JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true });
    let r = null;
    let refused = false;
    for (let i = 0; i < cfg.attempts; i++) {
      if (i > 0) await sleep(cfg.retryMs[Math.min(i - 1, cfg.retryMs.length - 1)]);
      m.attempts += 1;
      r = await post(base, token, body, cfg.timeoutMs);
      if (r.ok) break;
      if (r.status && r.status >= 400 && r.status < 500 && r.status !== 429) { refused = true; break; }
      if (r.status === 429 && Number.isFinite(r.retryAfter) && r.retryAfter * 1000 > cfg.retryMs[cfg.retryMs.length - 1]) break;
    }
    if (r && r.ok) { log('alert-sent', { template: m.template, attempts: m.attempts }); continue; }
    if (refused) { log('alert-refused', { template: m.template, status: r.status }); continue; }
    m.nextAt = now + Math.max(cfg.retryLaterSec, (r && Number.isFinite(r.retryAfter) ? r.retryAfter : 0)) * 1000;
    log('alert-failed', { template: m.template, attempts: m.attempts, ...(r && r.status ? { status: r.status } : { error: r && r.error }) });
    keep.push(m);
  }
  state.outbox = keep;
}
