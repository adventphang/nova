// heartbeat.mjs: the optional off-machine dead-man alarm: the host's ping to a free Healthchecks.io check.
//
// The host pings the check after a clean tick, never more than heartbeat.periodSec (five minutes) apart. The check
// is set in Healthchecks.io to a period of 5 minutes and a grace of 20 (checkPeriodMinutes, checkGraceMinutes in
// ops/clock/host.json, which say what the owner set there). When the pings stop, because the machine is off, the power
// or the network is out, or the host has died or can no longer finish a clean tick, Healthchecks.io tells the owner
// through its own integrations (its Telegram bot, e-mail), and again when they resume. That path shares nothing with
// Nova's bot, her session or this machine. The owner pauses the check in Healthchecks.io when they switch the machine
// off on purpose; the next ping resumes it.
//
// A ping is a plain GET with no body, no query string and no headers of its own: it tells Healthchecks.io only that
// this machine is up. It is forced to IPv4, the more reliable path on home networks. A round is tried `attempts` times, `retryMs`
// apart; a refusal (a 4xx) ends the round at once. A failed round is tried again `retryLaterSec` later (each tick,
// as shipped). Nothing here throws into the host, and the host never waits on a ping between ticks.
//
// The ping URL is a secret, kept in state/secrets/healthchecks-ping-url.txt (one line, written once by the owner). The
// ping is optional: with no file the host logs 'ping-unconfigured' once and sends nothing, which is never an error.
// The file is read before each round, so a URL saved later takes effect without a restart, and it is never logged,
// printed or written anywhere. Only https://hc-ping.com/<uuid> or https://hc-ping.com/<ping key>/<slug> is used;
// anything else is 'bad-url' and nothing is sent. A URL changed by the session only points the pings away from the
// owner's check, which then raises the alarm itself.
//
// Setting it up:
//   1. Create a free Healthchecks.io account.
//   2. Add a check with a simple schedule: period 5 minutes, grace 20 minutes, and an integration that reaches you.
//   3. Save the check's ping URL as one line in state/secrets/healthchecks-ping-url.txt.
//   4. Run `node ops/clock/host.mjs --ping` and expect {"outcome":"pinged"}. The running host keeps the check green
//      from its next tick, with no restart.
//
// Exports: pingTarget(env, repo), pingRound(target, cfg), checkConfig(heartbeat), pingOverrides(env).
// Overrides for tests (each refused without NOVA_LAUNCHER_STATE, the test state folder): NOVA_HOST_PING_URL_FILE
// (another URL file) and NOVA_HOST_PING_ORIGIN (a base URL on this machine only, put in place of
// https://hc-ping.com). A test state folder never reads the real URL file and never reaches Healthchecks.io: without
// both overrides its target is 'test-world', and nothing is sent.
//
// Node built-ins only. British English in prose and logs; American English in identifiers.

import { readFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import { join } from 'node:path';

export const HC_ORIGIN = 'https://hc-ping.com';
const UUID = /^\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SLUG = /^\/[A-Za-z0-9_-]{22}\/[a-z0-9_-]{1,100}$/;
const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];

// Throws when a ping override is set outside a test state folder, or the origin names another machine.
export function pingOverrides(env) {
  for (const k of ['NOVA_HOST_PING_URL_FILE', 'NOVA_HOST_PING_ORIGIN']) {
    if (env[k] && !env.NOVA_LAUNCHER_STATE) throw new Error(`${k} is for a test state folder only`);
  }
  const o = env.NOVA_HOST_PING_ORIGIN;
  if (!o) return;
  let u;
  try { u = new URL(o); } catch { throw new Error('NOVA_HOST_PING_ORIGIN is not a URL'); }
  if (!['http:', 'https:'].includes(u.protocol) || !LOOPBACK.includes(u.hostname)) throw new Error('NOVA_HOST_PING_ORIGIN may only name this machine');
}

// The problems with a heartbeat config block, as a list (empty when it is usable).
export function checkConfig(h) {
  const pos = (v) => typeof v === 'number' && v > 0;
  if (!h || typeof h !== 'object') return ['heartbeat is missing'];
  const problems = [];
  for (const k of ['periodSec', 'timeoutMs', 'retryLaterSec', 'checkPeriodMinutes', 'checkGraceMinutes']) if (!pos(h[k])) problems.push(`heartbeat.${k} must be a positive number`);
  if (!Number.isInteger(h.attempts) || h.attempts < 1) problems.push('heartbeat.attempts must be a whole number');
  if (!Array.isArray(h.retryMs) || !h.retryMs.length || !h.retryMs.every(pos)) problems.push('heartbeat.retryMs must be a list of positive numbers');
  if (problems.length) return problems;
  if (h.periodSec > h.checkPeriodMinutes * 60) problems.push('heartbeat.periodSec must not be longer than the check\'s period');
  const round = (h.attempts * h.timeoutMs + h.retryMs.slice(0, h.attempts - 1).reduce((a, b) => a + b, 0)) / 1000;
  if (h.periodSec + Math.max(round, h.retryLaterSec) >= h.checkGraceMinutes * 60) problems.push('heartbeat: a ping round must fit well inside the check\'s grace');
  return problems;
}

// Where to ping: { url } or { problem: 'no-url' | 'bad-url' | 'test-world' }. Never throws, and never returns the
// URL inside a problem.
export function pingTarget(env, repo) {
  const testWorld = !!env.NOVA_LAUNCHER_STATE;
  if (testWorld && (!env.NOVA_HOST_PING_URL_FILE || !env.NOVA_HOST_PING_ORIGIN)) return { problem: 'test-world' };
  const file = env.NOVA_HOST_PING_URL_FILE || join(repo, 'state', 'secrets', 'healthchecks-ping-url.txt');
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return { problem: 'no-url' }; }
  text = text.replace(/^﻿/, '').trim();
  if (!text) return { problem: 'no-url' };
  if (/\s/.test(text) || !text.startsWith(`${HC_ORIGIN}/`)) return { problem: 'bad-url' };
  let u;
  try { u = new URL(text); } catch { return { problem: 'bad-url' }; }
  if (u.origin !== HC_ORIGIN || u.username || u.password || u.search || u.hash || text.includes('?') || text.includes('#')) return { problem: 'bad-url' };
  if (!UUID.test(u.pathname) && !SLUG.test(u.pathname)) return { problem: 'bad-url' };
  const origin = testWorld ? new URL(env.NOVA_HOST_PING_ORIGIN).origin : HC_ORIGIN;
  return { url: `${origin}${u.pathname}` };
}

// One GET, forced to IPv4. Resolves { ok, status } or { ok: false, error } (an error code, never a message: a
// message could carry the URL).
function getOnce(url, timeoutMs) {
  return new Promise((done) => {
    let settled = false;
    const finish = (r) => { if (!settled) { settled = true; done(r); } };
    let req;
    try {
      const u = new URL(url);
      req = (u.protocol === 'https:' ? httpsRequest : httpRequest)(u, { method: 'GET', family: 4, timeout: timeoutMs }, (res) => {
        res.resume();
        res.on('end', () => finish({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode }));
        res.on('error', () => finish({ ok: false, error: 'response-failed' }));
      });
    } catch { finish({ ok: false, error: 'request-failed' }); return; }
    req.on('timeout', () => { finish({ ok: false, error: 'timeout' }); req.destroy(); });
    req.on('error', (e) => finish({ ok: false, error: (e && /^[A-Z_]+$/.test(e.code || '') && e.code) || 'request-failed' }));
    req.end();
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One round: up to cfg.attempts GETs. Resolves { ok, attempts, status?, error?, refused? }. Never throws.
export async function pingRound(target, cfg) {
  let r = { ok: false, error: 'request-failed' };
  let attempts = 0;
  for (let i = 0; i < cfg.attempts; i++) {
    if (i > 0) await sleep(cfg.retryMs[Math.min(i - 1, cfg.retryMs.length - 1)]);
    attempts += 1;
    try { r = await getOnce(target.url, cfg.timeoutMs); } catch { r = { ok: false, error: 'request-failed' }; }
    if (r.ok) break;
    if (r.status && r.status >= 400 && r.status < 500 && r.status !== 429) return { ...r, attempts, refused: true };
  }
  return { ...r, attempts };
}
