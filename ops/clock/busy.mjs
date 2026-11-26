#!/usr/bin/env node
// busy.mjs: busy markers: "a long run is in flight; do not restart Nova now".
//
// A marker is one small file, state/session/busy/<name>.json:
//   { v: 1, name, pid, what, since, until }
//   name   the run's name, also the file name: lower case letters, digits and hyphens, at most 64 (backup-run)
//   pid    the process whose life the marker lasts for, or null. With a pid, the marker ends when that process does,
//          so a helper that crashes never leaves one behind. Without one (a run spread over several commands), it
//          lasts until `until` or until it is cleared
//   what   a short label for Nova and the owner (letters, digits, spaces and . : _ -, at most 80); the host never
//          logs or sends it
//   since, until  epoch milliseconds; until is at most MAX_MINUTES after since
// The host's restart handler (ops/clock/restart.mjs) waits while any marker is live: its name is right, its times are
// believable, until is still ahead, and its pid (when it has one) is running. Anything else is stale and ignored, so a
// marker can only ever delay a restart, by MAX_MINUTES at most, never start one.
//
// Usage (CLI, from the repo root):
//   node ops/clock/busy.mjs set <name> --minutes <n> [--pid <pid>] [--what <label>]
//   node ops/clock/busy.mjs clear <name> [--pid <pid>]     only the marker that pid set, when --pid is given
//   node ops/clock/busy.mjs list                           every marker, live or stale
// A Node helper passes its own process (`--pid` with process.pid, or holdBusy below) and clears the marker in a
// `finally`. A shell's own pid is not always the process that runs the work (on Windows, Git Bash's $$ is not a Windows
// pid): from a shell, leave --pid out and clear the marker when the run ends.
// Output: one JSON line {outcome, ...}; exit 0, or 1 when refused.
//
// API (for Node helpers): holdBusy(name, { minutes, what }) -> release(); setBusy, clearBusy, readMarkers(dir, now,
// running), markerDir(), NAME, MAX_MINUTES.
// Override for tests: NOVA_HOST_SESSION_DIR (the session folder; markers go in its busy/), only with
// NOVA_LAUNCHER_STATE.
//
// Node built-ins only. British English in prose and logs; American English in identifiers.

import { readFileSync, writeFileSync, readdirSync, mkdirSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const WHAT = /^[A-Za-z0-9 .:_-]{0,80}$/;
export const MAX_MINUTES = 240;
const MIN = 60 * 1000;

export function markerDir(env = process.env) {
  if (env.NOVA_HOST_SESSION_DIR) {
    if (!env.NOVA_LAUNCHER_STATE) throw new Error('NOVA_HOST_SESSION_DIR is for a test state folder only');
    return join(env.NOVA_HOST_SESSION_DIR, 'busy');
  }
  return join(REPO, 'state', 'session', 'busy');
}

function writeAtomic(path, text) {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text);
  try { renameSync(tmp, path); } catch (e) { try { unlinkSync(tmp); } catch { /* gone */ } throw e; }
}

export function setBusy(name, { minutes, pid = null, what = '', now = Date.now(), dir = markerDir() } = {}) {
  if (!NAME.test(String(name))) throw new Error('a marker name is lower case letters, digits and hyphens');
  if (!Number.isFinite(minutes) || minutes <= 0 || minutes > MAX_MINUTES) throw new Error(`--minutes is more than 0 and at most ${MAX_MINUTES}`);
  if (pid !== null && (!Number.isInteger(pid) || pid <= 0)) throw new Error('--pid is a process id');
  if (!WHAT.test(String(what))) throw new Error('--what is a short plain label');
  mkdirSync(dir, { recursive: true });
  const marker = { v: 1, name, pid, what: String(what), since: now, until: now + Math.round(minutes * MIN) };
  writeAtomic(join(dir, `${name}.json`), `${JSON.stringify(marker)}\n`);
  return marker;
}

export function clearBusy(name, { pid = null, dir = markerDir() } = {}) {
  if (!NAME.test(String(name))) throw new Error('a marker name is lower case letters, digits and hyphens');
  const path = join(dir, `${name}.json`);
  if (pid !== null) {
    let m = null;
    try { m = JSON.parse(readFileSync(path, 'utf8')); } catch { return false; }
    if (!m || m.pid !== pid) return false;
  }
  try { unlinkSync(path); return true; } catch { return false; }
}

// A marker for this process's life, cleared by the function it returns (and stale anyway once the process ends).
export function holdBusy(name, { minutes, what = '' } = {}) {
  setBusy(name, { minutes, what, pid: process.pid });
  return () => clearBusy(name, { pid: process.pid });
}

// Every marker in the folder, each { name, live, why }. running(pid) says whether a process runs; it is the host's
// process table, which answers true when it cannot be read, so a marker then counts as live.
export function readMarkers(dir, now, running) {
  let files = [];
  try { files = readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return []; }
  const out = [];
  for (const f of files) {
    const fileName = f.slice(0, -5);
    if (!NAME.test(fileName)) continue;
    let m = null;
    try { m = JSON.parse(readFileSync(join(dir, f), 'utf8')); } catch { /* unreadable */ }
    const stale = (why) => out.push({ name: fileName, live: false, why });
    if (!m || typeof m !== 'object' || m.v !== 1 || m.name !== fileName) { stale('malformed'); continue; }
    if (!Number.isFinite(m.since) || !Number.isFinite(m.until) || m.since > now + MIN || m.until - m.since > MAX_MINUTES * MIN) { stale('bad-times'); continue; }
    if (m.until <= now) { stale('expired'); continue; }
    if (m.pid !== null && m.pid !== undefined) {
      if (!Number.isInteger(m.pid) || m.pid <= 0) { stale('malformed'); continue; }
      if (!running(m.pid)) { stale('process-ended'); continue; }
    }
    out.push({ name: fileName, live: true, why: null });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

function pidRunning(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return !!e && e.code === 'EPERM'; }
}

function cli(argv) {
  const [verb, name, ...rest] = argv;
  const opts = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--minutes') opts.minutes = Number(rest[++i]);
    else if (a === '--pid') opts.pid = Number(rest[++i]);
    else if (a === '--what') opts.what = rest[++i];
    else throw new Error(`unknown argument ${a}`);
  }
  const dir = markerDir();
  if (verb === 'set') {
    const m = setBusy(name, { minutes: opts.minutes, pid: opts.pid ?? null, what: opts.what ?? '', dir });
    return { outcome: 'set', name: m.name, until: new Date(m.until).toISOString() };
  }
  if (verb === 'clear') return { outcome: clearBusy(name, { pid: opts.pid ?? null, dir }) ? 'cleared' : 'none', name };
  if (verb === 'list') return { outcome: 'listed', markers: readMarkers(dir, Date.now(), pidRunning) };
  throw new Error('usage: set <name> --minutes <n> [--pid <pid>] [--what <label>] | clear <name> [--pid <pid>] | list');
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    process.stdout.write(`${JSON.stringify(cli(process.argv.slice(2)))}\n`);
    process.exit(0);
  } catch (e) {
    process.stdout.write(`${JSON.stringify({ outcome: 'refused', problem: e.message })}\n`);
    process.exit(1);
  }
}
