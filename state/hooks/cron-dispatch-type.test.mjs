// cron-dispatch-type.test.mjs — static pins on crons.json: every enabled prompt leads with its
// [nova-job:<name>] tag and points at what governs it, and every prompt that dispatches to a background
// subagent names one of the four dispatch types and a model (MANUAL.md, Every heavy turn).
// Run: node --test state/hooks/cron-dispatch-type.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const manifest = JSON.parse(readFileSync(join(REPO, 'crons.json'), 'utf8'));
const jobs = manifest.jobs;
const TYPES = ['nova-orchestrator', 'nova-worker', 'nova-reviewer', 'nova-legwork'];
const DISPATCHES = /(run as a|to a|one|dispatch a) background/i;

test('every enabled prompt leads with its own [nova-job:] tag', () => {
  for (const j of jobs.filter((x) => x.enabled)) {
    assert.ok(j.prompt.startsWith(`[nova-job:${j.name}] `), `${j.name} prompt lead`);
  }
});

test('every procedure a prompt names exists', () => {
  for (const j of jobs) {
    for (const [p] of j.prompt.matchAll(/procedures\/[\w.-]+\.md/g)) assert.ok(existsSync(join(REPO, p)), `${j.name}: ${p}`);
  }
});

test('every enabled prompt that dispatches to a background subagent names a type and a model', () => {
  const seen = [];
  for (const j of jobs.filter((x) => x.enabled)) {
    if (!DISPATCHES.test(j.prompt)) continue;
    seen.push(j.name);
    assert.ok(TYPES.some((t) => j.prompt.includes('`' + t + '`') || j.prompt.includes(t + ' subagent')), `${j.name} names no subagent_type`);
    assert.ok(/Sonnet|Opus|Haiku/.test(j.prompt), `${j.name} names no model`);
  }
  assert.ok(!seen.includes('nightly-backup'), 'the nightly backup pushes, so it never dispatches');
});

test('the main-session jobs say so', () => {
  for (const name of ['memory-consolidate', 'self-improve', 'morning-briefing', 'advance', 'nightly-backup']) {
    const j = jobs.find((x) => x.name === name);
    assert.ok(j, name);
    assert.match(j.prompt, /Run in the main session/, `${name} runs in the main session`);
  }
});

test('the nightly backup pushes only to a private remote', () => {
  const j = jobs.find((x) => x.name === 'nightly-backup');
  for (const s of ['gh repo view', '--json visibility', 'PRIVATE', 'backupConfirmed.nova', 'backupConfirmed.memory', 'no force']) assert.ok(j.prompt.includes(s), s);
});
