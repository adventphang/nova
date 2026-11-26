#!/usr/bin/env node
// ledger.mjs: Nova's ledger of open loops. The validator and the CLI in one file; this header is the contract.
//
// The ledger holds each promise Nova makes to the owner: when it was opened, what was promised, where it came from
// (a Telegram message id, say), when to look again, and the evidence that will close it. It is machine-only: the store
// is gitignored, and it holds a one-line description and ids, never a secret, an account or card number, a money
// figure, health details or a message body (the field guards below refuse them).
//
// Store: state/ledger/ledger.json in the MAIN checkout (found through git's common dir, so a run in a worktree and a
// run in the live checkout address the same file), one JSON document { v: 1, entries: [...] }. An entry is
// { id, what, source, opened, due, look_again, closes_on, status (open|closed|dropped), closed_at, evidence, note,
// updated_at }. Tests only: NOVA_LEDGER_FILE names another store; NOVA_LEDGER_NOW (a time as below) fixes the clock.
//
// Usage (every answer is one line of JSON on stdout; a failure exits non-zero with { ok: false, code, field? } and
// never quotes the text it refused):
//   node ops/ledger/ledger.mjs add --what <text> --source <id> --look-again <time> --closes-on <text> [--id <id>] [--due <time>] [--note <text>]
//   node ops/ledger/ledger.mjs look-again <id> <time> [--note <text>]
//   node ops/ledger/ledger.mjs close <id> --evidence <text>
//   node ops/ledger/ledger.mjs drop <id> --evidence <the owner's words>
//   node ops/ledger/ledger.mjs list [--due | --today | --all]
//   node ops/ledger/ledger.mjs check
// A time is ISO with an offset (2026-10-23T16:30:00+02:00, or Z), or "YYYY-MM-DD HH:MM" taken as the machine's local
// time (stored with its local offset). Quote a "YYYY-MM-DD HH:MM" time as ONE argument. A flag followed by another
// --flag is a usage error (exit 2).
// list: every open entry, soonest first. --due: those wanted at or before now, most overdue first. --today: those wanted
// before the end of today (local), so a morning run sees the day ahead. --all: the open ones, then the finished ones,
// latest first. "Wanted" is the earlier of look_again and due; list orders by it too.
// Exit codes: 0 done, 1 refused or invalid, 2 usage, 10 the ledger lock is busy, 20 lock fault.
// Exit 10 is a busy lock: check it with `node state/hooks/lock.mjs status --lock ledger`; a CLI killed between acquire and
// release leaves a lock that never beat, reclaimed after up to 30 minutes. A release that finds the lock not ours does not
// fail the run: the answer carries `lock_release: <status>` and the exit stays 0. The write has landed; on
// `lock_release: lost` report the write as done and add one ⚠️ digest line that the ledger lock was not ours at release.
//
// The digit guard: a run of 12 or more digits (spaces and hyphens taken out) is refused as an account or card number.
// ISO days and Telegram message ids are masked first; a Telegram stretch of 11 digits or fewer is masked, a longer one
// is refused.
//
// Writes: the whole new document is validated, written to ledger.json.<pid>.tmp beside the store and renamed over it,
// under the `ledger` lock (state/hooks/lock.mjs, procedures/lock.md).
//
// Exports: STORE_FILE, STATUSES, ID, TEXT_MAX, instant, parseTime, textProblem, entryProblem, readLedger, validateDoc, withStore.
// Node built-ins only. British English in prose; American English in identifiers.

import { readFileSync, writeFileSync, statSync, renameSync, unlinkSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { acquire, release } from '../../state/hooks/lock.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..');

export const STORE_FILE = 'ledger.json';
export const STATUSES = Object.freeze(['open', 'closed', 'dropped']);
export const ID = /^[a-z0-9][a-z0-9-]{2,56}$/;
export const TEXT_MAX = 600;
const MAX_BYTES = 2 * 1024 * 1024;
const MAX_ENTRIES = 5000;

// ---------------------------------------------------------------------------
// Times
// ---------------------------------------------------------------------------

// An ISO date-time ending in Z or an offset such as +02:00, as an instant; null when it is not one.
export function instant(v) {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(v)) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

const pad = (n) => String(n).padStart(2, '0');

// The local UTC offset of a Date as +HH:MM / -HH:MM.
function offsetOf(d) {
  const mins = -d.getTimezoneOffset();
  const sign = mins < 0 ? '-' : '+';
  const a = Math.abs(mins);
  return `${sign}${pad(Math.floor(a / 60))}:${pad(a % 60)}`;
}

// A Date as a stored time: local wall clock, seconds, local offset.
function localIso(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${offsetOf(d)}`;
}

// What a person types, as a stored time: an ISO time with an offset as it stands, or "YYYY-MM-DD HH:MM" (also with a
// T, and optional seconds) taken as local time. null when it is neither, or not a real date, or a local time the clock
// skips (a daylight-saving gap).
export function parseTime(s) {
  if (typeof s !== 'string') return null;
  const t = s.trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(t);
  if (m) {
    const [y, mo, d, h, mi, sec] = m.slice(1).map((x) => (x === undefined ? 0 : Number(x)));
    if (!realClock(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6] || '00'}`)) return null;
    const dt = new Date(y, mo - 1, d, h, mi, sec);
    if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d || dt.getHours() !== h || dt.getMinutes() !== mi) return null;
    return localIso(dt);
  }
  return instant(t) === null || !realClock(t) || !realOffset(t) ? null : t;
}

// Whether the UTC offset of an ISO time is a real one: Z, or +/-HH:MM from -12:00 to +14:00 with minutes under 60.
function realOffset(iso) {
  const m = /([+-])(\d{2}):(\d{2})$/.exec(iso);
  if (!m) return true;
  const h = Number(m[2]);
  const mi = Number(m[3]);
  return mi < 60 && (m[1] === '-' ? h < 12 || (h === 12 && mi === 0) : h < 14 || (h === 14 && mi === 0));
}

// Whether the date and clock in an ISO time are real (not 2026-02-30 or 24:00): the parts survive a round trip through
// Date. Input side only: instant() stays lenient, so a stored value is never judged again.
function realClock(iso) {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?/.exec(iso);
  if (!m) return false;
  const [y, mo, d, h, mi, sec] = m.slice(1).map((x) => (x === undefined ? 0 : Number(x)));
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d && h < 24 && mi < 60 && sec < 60;
}

// The ledger's "now" as a stored time: local, with its offset.
function nowIso() {
  const fixed = process.env.NOVA_LEDGER_NOW ? parseTime(process.env.NOVA_LEDGER_NOW) : null;
  if (fixed) return fixed;
  return localIso(new Date());
}

// The end of the local day that holds the instant nowMs, in epoch ms (the last millisecond before local midnight).
function endOfLocalDay(nowMs) {
  const d = new Date(nowMs);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1).getTime() - 1;
}

// ---------------------------------------------------------------------------
// Field guards: a one-line description and ids, never a secret, a number or a body
// ---------------------------------------------------------------------------

// A common currency code or symbol right before a number is a money figure.
const CURRENCY = /(?:\b(?:USD|EUR|GBP|JPY|CNY|INR|AUD|CAD|NZD|CHF|SGD|HKD|SEK|NOK|DKK|PLN|ZAR|BRL|MXN|KRW|IDR|THB|AED|SAR|TRY|NGN|KES)|[$€£¥₹₩₦₱])\s*\d/i;
const SECRET = /(?<![A-Za-z0-9])(?:sk-|ghp_|xox)[A-Za-z0-9_-]{6,}|\bBearer\s+\S|-----BEGIN/;

// The digit guard. A run of 12 or more digits, once spaces and hyphens are taken out, is an account or card number.
// Two masks come first, so ordinary text is not caught: an ISO day (a date range included), and Telegram message ids.
// A Telegram stretch starts at the word Telegram and runs through every digit, space, hyphen, comma, "and" and further
// "Telegram" word after it, so adjacent lists and digits glued on count as ONE stretch. A stretch of 11 digits or
// fewer (one or two ids) is masked; a longer one is refused. A date glued to other digits (or hyphen-glued to a digit
// run that is not a date) is not masked. Longer ids stay refused: no field needs one.
const DAY = String.raw`\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])`;
// A day, or a range of days, not glued to other digits: no digit before it or after it, and no digit-hyphen before or
// hyphen-digit after the whole range (so 2026-10-15-1234-5678 is not masked, but 2026-10-26-2026-10-30 is).
const ISO_DAY = new RegExp(String.raw`(?<!\d)(?<!\d-)${DAY}(?:\s*[-–]\s*${DAY})*(?!\d)(?!-\d)`, 'g');
const TG_MAX_DIGITS = 11;
const TG_STRETCH = /\bTelegram(?:[\s,\-–\d]|\band\b|\bTelegram\b)*/gi;

function digitsProblem(v) {
  let s = v.replace(ISO_DAY, 'D');
  let tgLong = false;
  s = s.replace(TG_STRETCH, (m) => {
    if (m.replace(/\D/g, '').length > TG_MAX_DIGITS) { tgLong = true; return m; }
    return 'T';
  });
  if (tgLong) return 'digits';
  return /\d{12,}/.test(s.replace(/[\s-]/g, '')) ? 'digits' : null;
}

// The first reason a text field is refused, as a code, or null. required: an absent or blank text is 'missing'.
// Codes: missing, invalid, multiline, too-long, digits, currency, secret. Never the text itself.
export function textProblem(v, required = true) {
  if (v === null || v === undefined) return required ? 'missing' : null;
  if (typeof v !== 'string') return 'invalid';
  if (v.trim().length === 0) return required ? 'missing' : 'invalid';
  if (/[\r\n]/.test(v)) return 'multiline';
  if (v.length > TEXT_MAX) return 'too-long';
  if (digitsProblem(v)) return 'digits';
  if (CURRENCY.test(v)) return 'currency';
  if (SECRET.test(v)) return 'secret';
  return null;
}

const timeOk = (v) => instant(v) !== null;

// The first contract problem in one entry as { field, code }, or null. seen: the ids taken by the entries before it.
export function entryProblem(e, seen) {
  const bad = (field, code) => ({ field, code });
  if (!e || typeof e !== 'object' || Array.isArray(e)) return bad('entry', 'invalid');
  if (typeof e.id !== 'string' || !ID.test(e.id)) return bad('id', 'invalid');
  if (seen.has(e.id)) return bad('id', 'duplicate');
  for (const f of ['what', 'source', 'closes_on']) {
    const c = textProblem(e[f], true);
    if (c) return bad(f, c);
  }
  for (const f of ['evidence', 'note']) {
    const c = textProblem(e[f], false);
    if (c) return bad(f, c);
  }
  if (!STATUSES.includes(e.status)) return bad('status', 'invalid');
  if (!timeOk(e.opened)) return bad('opened', 'invalid');
  if (!timeOk(e.updated_at)) return bad('updated_at', 'invalid');
  for (const f of ['due', 'look_again', 'closed_at']) {
    if (e[f] !== null && e[f] !== undefined && !timeOk(e[f])) return bad(f, 'invalid');
  }
  if (e.status === 'open') {
    if (!timeOk(e.look_again)) return bad('look_again', 'missing');
  } else {
    if (!timeOk(e.closed_at)) return bad('closed_at', 'missing');
    if (textProblem(e.evidence, true)) return bad('evidence', 'missing');
  }
  return null;
}

// Problems across a whole entry list: [{ index, id, field, code }] (id only when it is a clean id).
export function validateDoc(entries) {
  const seen = new Set();
  const problems = [];
  entries.forEach((e, index) => {
    const p = entryProblem(e, seen);
    const clean = e && typeof e === 'object' && typeof e.id === 'string' && ID.test(e.id);
    if (clean) seen.add(e.id);
    if (p) problems.push({ index, id: clean ? e.id : null, ...p });
  });
  return problems;
}

// The store at path: { exists, code, entries, problems }. code is null when the file reads as a version-1 ledger (entries then
// holds every entry in file order, problems the ones that break the contract) or one of unreadable, not-json, bad-version,
// too-big. A missing file is exists false, code null, no entries.
export function readLedger(path) {
  const none = (exists, code) => ({ exists, code, entries: [], problems: [] });
  let size;
  try { size = statSync(path).size; } catch (e) { return e && e.code === 'ENOENT' ? none(false, null) : none(true, 'unreadable'); }
  if (size > MAX_BYTES) return none(true, 'too-big');
  let raw;
  try { raw = readFileSync(path, 'utf8'); } catch (e) { return e && e.code === 'ENOENT' ? none(false, null) : none(true, 'unreadable'); }
  let doc;
  try { doc = JSON.parse(raw.replace(/^﻿/, '')); } catch { return none(true, 'not-json'); }
  if (!doc || typeof doc !== 'object' || doc.v !== 1 || !Array.isArray(doc.entries)) return none(true, 'bad-version');
  if (doc.entries.length > MAX_ENTRIES) return none(true, 'too-big');
  return { exists: true, code: null, entries: doc.entries, problems: validateDoc(doc.entries) };
}

// ---------------------------------------------------------------------------
// The store: where it lives, how it is written
// ---------------------------------------------------------------------------

// The MAIN checkout's state/ dir through git's common dir; this checkout's state/ when git cannot answer.
function mainStateDir() {
  const r = spawnSync('git', ['-C', HERE, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' });
  const common = !r.error && r.status === 0 ? r.stdout.trim() : '';
  return common ? join(dirname(common), 'state') : join(REPO, 'state');
}

function storePath() {
  return process.env.NOVA_LEDGER_FILE ? resolve(process.env.NOVA_LEDGER_FILE) : join(mainStateDir(), 'ledger', STORE_FILE);
}

class Refusal extends Error {
  constructor(code, extra = {}, exit = 1) { super(code); this.code = code; this.extra = extra; this.exit = exit; }
}

function sleepMs(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

// Run fn(entries) -> { result, entries } under the ledger lock: read, change, validate the whole new document, write
// it atomically. entries is omitted when fn changed nothing. A store that already breaks the contract is not written.
// deps.release: a stand-in for the lock release, for tests only (it lets a test see a release that finds the lock lost).
export function withStore(fn, deps = {}) {
  const releaseLock = deps.release || release;
  const path = storePath();
  // A test store gets a lock of its own beside it, so a rehearsal never touches the live lock.
  const lockOpts = process.env.NOVA_LEDGER_FILE ? { path: `${path}.lock`, logPath: `${path}.locks.log` } : { lock: 'ledger' };
  let held = null;
  for (let attempt = 0; attempt < 6 && !held; attempt += 1) {
    const r = acquire({ ...lockOpts, owner: 'ledger-cli', command: 'ledger', quietBusy: attempt > 0 });
    if (r.ok) held = r;
    else if (r.exitCode === 10) sleepMs(80 * (attempt + 1));
    else throw new Refusal('lock-fault', {}, 20);
  }
  if (!held) throw new Refusal('busy', {}, 10);
  let res;
  try {
    const cur = readLedger(path);
    if (cur.code) throw new Refusal('store-unreadable', { reason: cur.code });
    if (cur.problems.length) throw new Refusal('store-invalid', { problems: cur.problems.length });
    const out = fn(cur.entries.map((e) => ({ ...e })));
    if (out.entries) {
      const problems = validateDoc(out.entries);
      if (problems.length) throw new Refusal('invalid-entry', { field: problems[0].field, reason: problems[0].code });
      if (out.entries.length > MAX_ENTRIES) throw new Refusal('store-full');
      const tmp = `${path}.${process.pid}.tmp`;
      try {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(tmp, `${JSON.stringify({ v: 1, entries: out.entries }, null, 2)}\n`);
        renameSync(tmp, path);
      } catch (e) {
        try { unlinkSync(tmp); } catch { /* nothing to clean */ }
        throw new Refusal('write-failed', { reason: (e && e.code) || 'EWRITE' });
      }
    }
    res = out.result;
    return res;
  } finally {
    // A release that finds the lock not ours is not an aborted run (procedures/lock.md, *Wording the ⚠️*): the exit stays 0, the answer says so.
    const rel = releaseLock({ ...lockOpts, owner: held.owner });
    if (!rel.ok && res && typeof res === 'object') res.lock_release = rel.status;
  }
}

// ---------------------------------------------------------------------------
// Entries
// ---------------------------------------------------------------------------

function newId(entries, dateIso, wanted) {
  if (wanted !== undefined) {
    if (typeof wanted !== 'string' || !ID.test(wanted)) throw new Refusal('invalid-entry', { field: 'id', reason: 'invalid' });
    if (entries.some((e) => e.id === wanted)) throw new Refusal('invalid-entry', { field: 'id', reason: 'duplicate' });
    return wanted;
  }
  const day = dateIso.slice(0, 10).replaceAll('-', '');
  for (let n = 1; ; n += 1) {
    const id = `p-${day}-${n}`;
    if (!entries.some((e) => e.id === id)) return id;
  }
}

function mkEntry(id, f) {
  return {
    id, what: f.what, source: f.source, opened: f.opened, due: f.due ?? null, look_again: f.look_again ?? null,
    closes_on: f.closes_on, status: f.status || 'open', closed_at: f.closed_at ?? null, evidence: f.evidence ?? null,
    note: f.note ?? null, updated_at: f.updated_at,
  };
}

function timeFlag(v, field, required) {
  if (v === undefined || v === null) {
    if (required) throw new Refusal('invalid-entry', { field, reason: 'missing' });
    return null;
  }
  const t = parseTime(v);
  if (t === null) throw new Refusal('invalid-entry', { field, reason: 'invalid' });
  return t;
}

function findOpen(entries, id) {
  const e = entries.find((x) => x.id === id);
  if (!e) throw new Refusal('not-found', { field: 'id' });
  if (e.status !== 'open') throw new Refusal('not-open', { field: 'id' });
  return e;
}

function cmdAdd(a) {
  const now = nowIso();
  const look = timeFlag(a.flags['look-again'], 'look_again', true);
  const due = timeFlag(a.flags.due, 'due', false);
  return withStore((entries) => {
    const id = newId(entries, now, a.flags.id);
    const e = mkEntry(id, {
      what: a.flags.what, source: a.flags.source, opened: now, due, look_again: look, closes_on: a.flags['closes-on'],
      note: a.flags.note, updated_at: now,
    });
    return { result: { ok: true, entry: e }, entries: [...entries, e] };
  });
}

function cmdLookAgain(a) {
  const id = a.positional[0];
  const look = timeFlag(a.positional[1], 'look_again', true);
  const now = nowIso();
  return withStore((entries) => {
    const e = findOpen(entries, id);
    e.look_again = look;
    e.updated_at = now;
    if (a.flags.note !== undefined) e.note = a.flags.note;
    return { result: { ok: true, entry: e }, entries };
  });
}

function cmdFinish(a, status) {
  const id = a.positional[0];
  const now = nowIso();
  return withStore((entries) => {
    const e = findOpen(entries, id);
    if (a.flags.evidence === undefined) throw new Refusal('invalid-entry', { field: 'evidence', reason: 'missing' });
    e.status = status;
    e.closed_at = now;
    e.evidence = a.flags.evidence;
    e.updated_at = now;
    return { result: { ok: true, entry: e }, entries };
  });
}

// When an entry next wants a look: its look-again, or its due time when that is earlier.
const wantedAt = (e) => Math.min(instant(e.look_again), e.due ? instant(e.due) ?? Infinity : Infinity);
const byLook = (x, y) => wantedAt(x) - wantedAt(y) || (x.id < y.id ? -1 : 1);

function cmdList(a) {
  const path = storePath();
  const r = readLedger(path);
  if (r.code) throw new Refusal('store-unreadable', { reason: r.code });
  const now = nowIso();
  const nowMs = instant(now);
  const good = r.entries.filter((e, i) => !r.problems.some((p) => p.index === i));
  const open = good.filter((e) => e.status === 'open').sort(byLook);
  let entries = open;
  if (a.flags.due) entries = open.filter((e) => wantedAt(e) <= nowMs);
  else if (a.flags.today) entries = open.filter((e) => wantedAt(e) <= endOfLocalDay(nowMs));
  else if (a.flags.all) {
    const rest = good.filter((e) => e.status !== 'open').sort((x, y) => instant(y.closed_at) - instant(x.closed_at));
    entries = [...open, ...rest];
  }
  return { ok: true, now, count: entries.length, skipped: r.problems.length, entries };
}

function cmdCheck() {
  const r = readLedger(storePath());
  const ok = r.code === null && r.problems.length === 0;
  const out = {
    ok, exists: r.exists, code: r.code, entries: r.entries.length,
    open: r.entries.filter((e) => e && e.status === 'open').length, problems: r.problems,
  };
  return { out, exit: ok ? 0 : 1 };
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const COMMANDS = {
  add: { flags: ['what', 'source', 'look-again', 'closes-on', 'id', 'due', 'note'], bools: [], pos: 0 },
  'look-again': { flags: ['note'], bools: [], pos: 2 },
  close: { flags: ['evidence'], bools: [], pos: 1 },
  drop: { flags: ['evidence'], bools: [], pos: 1 },
  list: { flags: [], bools: ['due', 'today', 'all'], pos: 0 },
  check: { flags: [], bools: [], pos: 0 },
};

function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const spec = COMMANDS[cmd];
  if (!spec) throw new Refusal('usage', {}, 2);
  const flags = {};
  const positional = [];
  for (let i = 0; i < rest.length; i += 1) {
    const t = rest[i];
    if (t.startsWith('--')) {
      const name = t.slice(2);
      if (spec.bools.includes(name)) flags[name] = true;
      else if (spec.flags.includes(name) && i + 1 < rest.length && !rest[i + 1].startsWith('--')) { flags[name] = rest[i + 1]; i += 1; }
      else throw new Refusal('usage', {}, 2);
    } else positional.push(t);
  }
  if (positional.length !== spec.pos) throw new Refusal('usage', {}, 2);
  return { cmd, flags, positional };
}

function run(argv) {
  const a = parseArgs(argv);
  switch (a.cmd) {
    case 'add': return { out: cmdAdd(a), exit: 0 };
    case 'look-again': return { out: cmdLookAgain(a), exit: 0 };
    case 'close': return { out: cmdFinish(a, 'closed'), exit: 0 };
    case 'drop': return { out: cmdFinish(a, 'dropped'), exit: 0 };
    case 'list': return { out: cmdList(a), exit: 0 };
    default: return cmdCheck();
  }
}

function main(argv) {
  let res;
  try { res = run(argv); } catch (e) {
    if (e instanceof Refusal) res = { out: { ok: false, code: e.code, ...e.extra }, exit: e.exit };
    else res = { out: { ok: false, code: 'fault' }, exit: 1 };
  }
  process.stdout.write(`${JSON.stringify(res.out)}\n`);
  return res.exit;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) process.exitCode = main(process.argv.slice(2));
