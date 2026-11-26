#!/usr/bin/env node
// cron-guard.mjs: Claude Code PreToolUse hook on CronCreate.
//
// The host is the clock (ops/clock/scheduler.mjs): it wakes the session for every enabled job in crons.json. A job it
// runs must not also be a cron in the session, or it runs twice. This hook denies a standing CronCreate (recurring not
// false) whose prompt carries a [nova-job:<name>] tag for a job that is enabled in crons.json while the host's
// schedule is on (schedule.enabled in ops/clock/host.json). Both files are read at every call, so an edit takes effect
// at once. Everything else passes: a one-off (recurring false), a prompt with no [nova-job:] tag ([nova-followup:],
// [nova-oneshot:], plain text), or a tag naming no enabled job. CronList and CronDelete are never touched.
//
// It fails open: an event or a file it cannot read allows the call and prints nothing. It guards against a job
// running twice, which is never a Door.
//
// Contract (Claude Code hooks): JSON on stdin {tool_name, tool_input: {cron, prompt, recurring}, ...}. A deny is printed
// as {"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny",...}} and exit 0. Nothing printed
// and exit 0 = allow.
// Test overrides, honoured only with NOVA_LAUNCHER_STATE (a test state folder): NOVA_HOST_CONFIG (another host
// config) and NOVA_HOST_CRONS (another manifest), as for host.mjs.
//
// Node built-ins only. British English in prose; American English in identifiers.

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const TAG = /\[nova-job:([a-z0-9][a-z0-9-]{0,63})\]/g;

function readStdin() {
  try { return readFileSync(0, 'utf8'); } catch { return ''; }
}

const test = (k) => (process.env[k] && process.env.NOVA_LAUNCHER_STATE ? process.env[k] : null);

// Whether the host is running the schedule, and the names of the enabled jobs in the manifest. Null when unreadable.
function hostJobs() {
  const sc = JSON.parse(readFileSync(test('NOVA_HOST_CONFIG') || join(REPO, 'ops', 'clock', 'host.json'), 'utf8')).schedule;
  if (!sc || typeof sc !== 'object' || typeof sc.enabled !== 'boolean') return null;
  if (!sc.enabled) return new Set();
  const m = JSON.parse(readFileSync(test('NOVA_HOST_CRONS') || join(REPO, 'crons.json'), 'utf8'));
  if (!m || !Array.isArray(m.jobs)) return null;
  return new Set(m.jobs.filter((j) => j && j.enabled === true && typeof j.name === 'string').map((j) => j.name));
}

const why = (name) => `cron-guard: the host runs ${name} on its crons.json schedule (node ops/clock/host.mjs --schedule), so a `
  + 'session cron would run it twice. To change when it runs, edit its entry in crons.json; the host takes the edit within a '
  + 'minute. CronCreate stays yours for short-lived checks: a one-off (recurring false), or a prompt with no [nova-job:] tag.';

function decide(raw) {
  let ev;
  try { ev = JSON.parse(raw); } catch { return null; }
  if (!ev || ev.tool_name !== 'CronCreate') return null;
  const input = ev.tool_input && typeof ev.tool_input === 'object' ? ev.tool_input : {};
  if (input.recurring === false || typeof input.prompt !== 'string') return null;
  const names = [...new Set([...input.prompt.matchAll(TAG)].map((m) => m[1]))];
  if (!names.length) return null;
  let jobs;
  try { jobs = hostJobs(); } catch { return null; }
  if (!jobs) return null;
  const hit = names.find((n) => jobs.has(n));
  return hit ? why(hit) : null;
}

try {
  const reason = decide(readStdin());
  if (reason) {
    process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason } })}\n`);
  }
} catch { /* fail open: a guard against a double run never blocks the session */ }
process.exitCode = 0;
