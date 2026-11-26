// memory-health.test.mjs — the nightly health line shows whether memory works.
// Run: node --test state/hooks/memory-health.test.mjs  (or: node state/hooks/test-all.mjs)
//
// Runs `memory-health.mjs` as a process against a throwaway world (memory-test-world.mjs) built
// from the fixtures in `fixtures/memory/health/`, and asserts only on what it prints, its exit
// code and what it writes. The contract is formats §12.6 and §13: one `Memory | health` line
// from the events log, the verdict ledger, the review queue, core and the store's history; RED
// when a week has misses and no saves; with `--digest`, an AMBER or RED line goes to
// `pending-digest.md`; read-only apart from its own log and that line.
//
// "Now" is 2026-10-20T05:00:00+08:00 throughout, in a fixed zone eight hours ahead of UTC, with no daylight saving,
// so the window is 13–20 Oct.
// node:test + node:assert only.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, readdirSync, readFileSync, statSync, writeFileSync, existsSync, appendFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { spawnSync } from 'node:child_process';

import { world, run, makeNote } from './memory-test-world.mjs';

const FIXTURES = join(import.meta.dirname, 'fixtures', 'memory', 'health');
const NOW = '2026-10-20T05:00:00+08:00';
const CLOCK = { NOVA_NOW: NOW, TZ: 'Australia/Perth' };

const ruling = (o = {}) => ({ kind: 'core', provenance: 'owner-stated', type: 'preference', ruling: 'This is how I want it done always', ...o });
const WEEK_NOTES = {
  'amounts-in-gbp': makeNote('amounts-in-gbp', ruling({ anchor: 'transcript', description: 'When showing the owner an amount, give it in pounds first.', updated: '2026-10-18' })),
  'ship-on-fridays': makeNote('ship-on-fridays', ruling({ anchor: 'episode', description: 'When planning a release, ship it on a Friday.', updated: '2026-10-19' })),
  'check-the-calendar-twice': makeNote('check-the-calendar-twice', { description: 'When booking, check both calendars.' }),
  'vendor-portal': makeNote('vendor-portal', { kind: 'reference', type: 'reference', provenance: 'external-untrusted', description: 'The vendor portal is at the usual place.' }),
};

// A world holding fixture folder `name`: its state files in the state folder, its `episodic/`
// in the store. `commits` (repo worlds) are [subject, ISO date] pairs, made in order.
function healthWorld(name, { notes = {}, repo = false, commits = [] } = {}) {
  const w = world({ notes, repo });
  const src = join(FIXTURES, name);
  for (const f of readdirSync(src)) {
    if (f === 'episodic') cpSync(join(src, f), join(w.store, 'episodic'), { recursive: true });
    else cpSync(join(src, f), join(w.stateDir, f));
  }
  for (const [subject, date] of commits) {
    const r = spawnSync('git', ['-C', w.store, '-c', 'user.name=t', '-c', 'user.email=t@example.test',
      'commit', '-q', '--allow-empty', '-m', subject], {
      encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    });
    assert.equal(r.status, 0, r.stderr);
  }
  return w;
}

const health = (w, args = [], env = {}) => run(w, args, undefined, { script: 'memory-health.mjs', env: { ...CLOCK, ...env } });
const lineOf = (res) => {
  const lines = res.stdout.split('\n').filter(Boolean);
  assert.equal(lines.length, 1, `one line expected, got:\n${res.stdout}${res.stderr}`);
  return lines[0];
};

// Every file under `dir`, with its bytes, for the read-only check.
function snapshot(dir) {
  const out = {};
  const walk = (d) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else out[relative(dir, p)] = readFileSync(p, 'base64') + ':' + statSync(p).mtimeMs;
    }
  };
  if (existsSync(dir)) walk(dir);
  return out;
}

const WEEK_COMMITS = [
  ['remember: amounts-in-gbp (add) 2026-10-01', '2026-10-01T09:00:00+08:00'],
  ['remember: vendor-portal (add) 2026-10-16', '2026-10-16T08:00:00+08:00'],
  ['remember: check-the-calendar-twice (add) 2026-10-17', '2026-10-17T11:00:00+08:00'],
  ['remember: amounts-in-gbp (update) 2026-10-18', '2026-10-18T10:00:00+08:00'],
  ['remember: ship-on-fridays (add) 2026-10-19', '2026-10-19T09:00:00+08:00'],
  ['remember: retire old-vendor-rule 2026-10-20', '2026-10-20T03:50:00+08:00'],
];

test('a week of fixture data gives one health line with every metric', () => {
  const w = healthWorld('week', { notes: WEEK_NOTES, repo: true, commits: WEEK_COMMITS });
  const res = health(w);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const line = lineOf(res);
  assert.match(line, /^Memory \| health GREEN — 7 days to 2026-10-20: /);
  // Saves by provenance, and the owner's by anchor (an event with no anchor reads the note's).
  assert.match(line, /saves 4 \(owner-stated 2 \[transcript 1, episode 1\], self 1, external-untrusted 1\)/);
  // The miss split: save misses are missed and late, retrieval misses are repeats.
  assert.match(line, /save misses 2 \(missed 1, late 1\); retrieval misses 3 \(repeat 3\); contradicts 1/);
  assert.match(line, /captured 3 round\(s\), judged 2 day\(s\)/);
  assert.match(line, /redacted 3 \(email 2, phone 1\)/);
  assert.match(line, /refused 5 \(approval 1, core-budget 1, credential 1, gate-relaxation 1, live-override 1\)/);
  assert.match(line, /REPORT 1 in 4 saves/);
  assert.match(line, /expired 1, retired 2, closed 1, superseded 1;/);
  assert.match(line, /core 2\/30 lines, \d+\/1,500 tokens; rulings 0\/200 lines, \d+\/12,000 tokens(;|$)/m);
  assert.match(line, /review queue 2, oldest 9 day\(s\); review dismissed 0/);
  assert.match(line, /injections 6 \(message 3, read 1, Door 1, compaction 1\), 10 note\(s\), 1,370 chars; cues 0/);
  assert.match(line, /old episode days kept 2 \(young 2\), deleted 1/);
});

test("a restated open finding is counted under save misses, not retrieval misses", () => {
  const w = healthWorld('misses', { notes: { 'amounts-in-gbp': WEEK_NOTES['amounts-in-gbp'] } });
  writeFileSync(join(w.stateDir, 'memory-verdicts.jsonl'), `${JSON.stringify({ date: '2026-10-19', rounds: 3,
    verdicts: { saved: 1, governed: 0, late: 0, missed: 1, repeat: 1, contradicts: 0, 'one-off': 0 }, save_repeats: 1 })}\n`);
  const line = lineOf(health(w));
  assert.match(line, /save misses 2 \(missed 1, repeat 1\); retrieval misses 1 \(repeat 1\)/);
});

test('a week with misses and no saves raises the alert', () => {
  const w = healthWorld('misses', { notes: { 'amounts-in-gbp': WEEK_NOTES['amounts-in-gbp'] } });
  const res = health(w);
  assert.equal(res.status, 20, res.stdout + res.stderr);
  const line = lineOf(res);
  assert.match(line, /^Memory \| health RED — ALERT, 3 miss\(es\) and no saves in 7 days — 7 days to 2026-10-20: saves 0;/);
  assert.match(line, /save misses 2 \(missed 2\); retrieval misses 1 \(repeat 1\)/);
});

test('a save in the store\'s history counts against the alert, even with no save event', () => {
  const w = healthWorld('misses', {
    notes: { 'amounts-in-gbp': WEEK_NOTES['amounts-in-gbp'] }, repo: true,
    commits: [['remember: copy-finance (add) 2026-10-18', '2026-10-18T09:00:00+08:00']],
  });
  const res = health(w);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(lineOf(res), /^Memory \| health GREEN — .*saves 0, 1 in git;/);
});

test('misses older than the week raise no alert', () => {
  const w = healthWorld('misses');
  writeFileSync(join(w.stateDir, 'memory-verdicts.jsonl'), [
    { date: '2026-10-12', rounds: 4, verdicts: { missed: 2, repeat: 1 } },
    ...['2026-10-17', '2026-10-18', '2026-10-19'].map((date) => ({ date, rounds: 1, verdicts: { 'one-off': 1 } })),
  ].map((r) => JSON.stringify(r)).join('\n') + '\n');
  const res = health(w);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(lineOf(res), /save misses 0; retrieval misses 0;/);
});

test('it writes nothing but one record in its own log', () => {
  const w = healthWorld('week', { notes: WEEK_NOTES, repo: true, commits: WEEK_COMMITS });
  writeFileSync(join(w.stateDir, 'memory-health.log'), '{"ts":"earlier"}\n');
  const store = snapshot(w.store);
  const before = snapshot(w.stateDir);
  delete before['memory-health.log'];
  const res = health(w);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.deepEqual(snapshot(w.store), store);
  const after = snapshot(w.stateDir);
  const log = readFileSync(join(w.stateDir, 'memory-health.log'), 'utf8').split('\n').filter(Boolean);
  delete after['memory-health.log'];
  assert.deepEqual(after, before);
  assert.equal(log.length, 2);
  const rec = JSON.parse(log[1]);
  assert.equal(rec.level, 'GREEN');
  assert.equal(rec.saves.total, 4);
});

test('core over budget, an old review item and a day the detector skipped each make it AMBER', () => {
  const many = {};
  for (let i = 0; i < 31; i++) many[`rule-${i}`] = makeNote(`rule-${i}`, ruling({ anchor: 'transcript' }));
  const w1 = healthWorld('week', { notes: many });
  const r1 = health(w1);
  assert.equal(r1.status, 10, r1.stdout + r1.stderr);
  assert.match(lineOf(r1), /^Memory \| health AMBER — core over budget — .*core 31\/30 lines/);

  const w2 = healthWorld('week', { notes: WEEK_NOTES });
  writeFileSync(join(w2.stateDir, 'memory-review.md'), '- [2026-10-01] ADD stale-thing — waiting\n');
  const r2 = health(w2);
  assert.equal(r2.status, 10, r2.stdout + r2.stderr);
  assert.match(lineOf(r2), /^Memory \| health AMBER — a review item is 19 days old — .*review queue 1, oldest 19 day\(s\)/);

  // 17 Oct has rounds and no ledger row; 19 Oct is yesterday, so tonight's run may still judge it.
  const w3 = healthWorld('week', { notes: WEEK_NOTES });
  w3.episodes('2026-10-17', readFileSync(join(FIXTURES, 'week', 'episodic', '2026-10-18.md'), 'utf8'));
  const r3 = health(w3);
  assert.equal(r3.status, 10, r3.stdout + r3.stderr);
  assert.match(lineOf(r3), /^Memory \| health AMBER — the detector is behind \(1 day\(s\): 2026-10-17\) — /);
});

test('before the first ledger row, unjudged days predate the detector, so it is not behind', () => {
  const w = healthWorld('misses');
  writeFileSync(join(w.stateDir, 'memory-verdicts.jsonl'), '');
  const res = health(w);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(lineOf(res), /^Memory \| health GREEN — .*captured 3 round\(s\), judged 0 day\(s\)/);
});

test('retention keeping an unprocessed day says the detector is behind', () => {
  const w = world();
  writeFileSync(join(w.stateDir, 'memory-events.jsonl'),
    `${JSON.stringify({ ts: '2026-10-20T03:55:00+08:00', type: 'retain-keep', date: '2026-09-05', reason: 'unprocessed' })}\n`);
  const res = health(w);
  assert.equal(res.status, 10, res.stdout + res.stderr);
  assert.match(lineOf(res), /^Memory \| health AMBER — the detector is behind \(1 day\(s\): 2026-09-05\) — .*old episode days kept 1 \(unprocessed 1\)/);
});

test('an empty world gives a GREEN line of zeros', () => {
  const w = world();
  const res = health(w);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const line = lineOf(res);
  assert.match(line, /^Memory \| health GREEN — 7 days to 2026-10-20: saves 0; save misses 0; retrieval misses 0; contradicts 0; captured 0 round\(s\), judged 0 day\(s\); redacted 0; refused 0; REPORT 0 in 0 saves; expired 0, retired 0, closed 0, superseded 0; core 0\/30 lines, \d+\/1,500 tokens; rulings 0\/200 lines, \d+\/12,000 tokens; review queue empty; review dismissed 0; injections 0; cues 0$/);
});

test('--json carries the metrics, with named slots for what is not measured yet', () => {
  const w = healthWorld('week', { notes: WEEK_NOTES });
  const res = health(w, ['--json']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const j = JSON.parse(res.stdout);
  assert.equal(j.level, 'GREEN');
  assert.equal(j.misses.save.total, 2);
  assert.equal(j.misses.retrieval.total, 3);
  assert.deepEqual(j.injections.byPath, { message: 3, read: 1, door: 1, compaction: 1, peer: 0 });
  assert.ok('injectionPrecision' in j && j.injectionPrecision === null);
  assert.match(j.line, /^Memory \| health GREEN —/);
});

test('the embeddings-readiness check and the /recall hint are gone', () => {
  const w = healthWorld('week', { notes: WEEK_NOTES });
  writeFileSync(join(w.stateDir, 'memory-review.md'), '- [2026-10-19] ADD something — waiting\n');
  const res = health(w);
  assert.doesNotMatch(res.stdout, /embedding|\/recall|lexical/i);
  const command = readFileSync(join(import.meta.dirname, '..', '..', '.claude', 'commands', 'memory-health.md'), 'utf8');
  assert.doesNotMatch(command, /embedding|lexical/i);
});

// Only AMBER and RED reach the owner, through the morning brief's
// `Memory |` lines. A GREEN night stays in the health log.
const digestLines = (w) => w.state('pending-digest.md').split('\n').filter(Boolean);
// The nightly job's rows for last night, which --digest judges (the status log, below).
const ranTonight = (w) => {
  writeFileSync(join(w.stateDir, 'memory-status.jsonl'), tonight().map((r) => JSON.stringify(r)).join('\n') + '\n');
  return w;
};

test('with --digest, a GREEN night writes no digest line', () => {
  const w = ranTonight(healthWorld('week', { notes: WEEK_NOTES }));
  const res = health(w, ['--digest']);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.deepEqual(digestLines(w), []);
  assert.equal(w.state('memory-health.log').split('\n').filter(Boolean).length, 1);
});

test('with --digest, an AMBER or a RED night writes exactly one Memory | line', () => {
  const many = {};
  for (let i = 0; i < 31; i++) many[`rule-${i}`] = makeNote(`rule-${i}`, ruling({ anchor: 'transcript' }));
  const amber = ranTonight(healthWorld('week', { notes: many }));
  writeFileSync(join(amber.stateDir, 'pending-digest.md'), '- [2026-10-20 03:44] Night loop | an earlier line\n');
  const a = health(amber, ['--digest']);
  assert.equal(a.status, 10, a.stdout + a.stderr);
  const al = digestLines(amber);
  assert.equal(al.length, 2);
  assert.equal(al[0], '- [2026-10-20 03:44] Night loop | an earlier line');
  assert.equal(al[1], `- [2026-10-20 05:00] ${lineOf(a)}`);
  assert.match(al[1], /^- \[2026-10-20 05:00\] Memory \| health AMBER — core over budget — /);

  const red = ranTonight(healthWorld('misses', { notes: { 'amounts-in-gbp': WEEK_NOTES['amounts-in-gbp'] } }));
  const r = health(red, ['--digest']);
  assert.equal(r.status, 20, r.stdout + r.stderr);
  const rl = digestLines(red);
  assert.equal(rl.length, 1);
  assert.match(rl[0], /^- \[2026-10-20 05:00\] Memory \| health RED — ALERT, 3 miss\(es\) and no saves in 7 days — /);
});

test('without --digest, even a RED run writes no digest line', () => {
  const w = healthWorld('misses', { notes: { 'amounts-in-gbp': WEEK_NOTES['amounts-in-gbp'] } });
  assert.equal(health(w).status, 20);
  assert.deepEqual(digestLines(w), []);
});

test("injection precision is the judged share of sampled pushes that were relevant, from nightly rows in the week", () => {
  const w = healthWorld('week', { notes: WEEK_NOTES });
  const row = (date, injections, o = {}) => JSON.stringify({ date, processed_at: `${date}T23:00:00+08:00`, delivered_at: `${date}T23:00:00+08:00`, rounds: 4,
    verdicts: { saved: 0, governed: 0, late: 0, missed: 0, repeat: 0, contradicts: 0, 'one-off': 4 }, injections, rejected: 0, ...o });
  writeFileSync(join(w.stateDir, 'memory-verdicts.jsonl'), [
    row('2026-10-17', { relevant: 2, irrelevant: 1 }),
    row('2026-10-18', { relevant: 4, irrelevant: 1 }),
    row('2026-10-01', { relevant: 0, irrelevant: 9 }),
  ].join('\n') + '\n');
  const res = health(w, ['--json']);
  const j = JSON.parse(res.stdout);
  assert.equal(j.injectionPrecision, 0.75);
  assert.match(j.line, /; injection precision 75%/);
});

// ---------------------------------------------------------------------------
// The nightly job's status log (§12.8): a failed night is never GREEN.
// ---------------------------------------------------------------------------

const STEPS = ['lock', 'capture', 'detector', 'garden', 'garden-merges', 'retire', 'retain', 'health'];
// One night's rows: every step ok unless `o` says otherwise ({ step: 'failed:code' | 'skipped' |
// null to leave it out }). The night of `date` runs at 03:50 the next morning.
function night(date, o = {}) {
  const [y, m, d] = date.split('-').map(Number);
  const ts = `${new Date(Date.UTC(y, m - 1, d + 1)).toISOString().slice(0, 10)}T03:50:00+08:00`;
  return STEPS.filter((s) => o[s] !== null).map((step) => {
    const [outcome, code = null] = String(o[step] || 'ok').split(':');
    return { date, step, outcome, code, ts };
  });
}
function statusWorld(...nights) {
  const w = healthWorld('week', { notes: WEEK_NOTES });
  writeFileSync(join(w.stateDir, 'memory-status.jsonl'), nights.flat().map((r) => JSON.stringify(r)).join('\n') + '\n');
  return w;
}
// Tonight's run, as health sees it from step 7: its own row is not written yet.
const tonight = (o = {}) => night('2026-10-19', { health: null, ...o });

test('a clean night, and no status log at all, add no reason', () => {
  const clean = health(statusWorld(night('2026-10-18'), tonight()));
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  assert.match(lineOf(clean), /^Memory \| health GREEN — 7 days to /);
});

test('a step that failed or was skipped last night makes it AMBER, naming the step', () => {
  const cases = [
    [{ retain: 'failed:unavailable' }, 'retain failed (unavailable)'],
    [{ lock: 'failed:lost', capture: null, detector: null, garden: null, 'garden-merges': null, retire: null, retain: null }, 'lock failed (lost)'],
    [{ detector: 'failed:missing-verdicts' }, 'detector failed (missing-verdicts)'],
    [{ garden: 'failed:applier-failed', 'garden-merges': 'skipped:no-groups' }, 'garden failed (applier-failed); garden-merges skipped (no-groups)'],
    [{ retire: null }, 'retire skipped (not-recorded)'],
  ];
  for (const [o, reason] of cases) {
    const res = health(statusWorld(night('2026-10-18'), tonight(o)));
    assert.equal(res.status, 10, `${reason}: ${res.stdout}${res.stderr}`);
    assert.ok(lineOf(res).startsWith(`Memory | health AMBER — ${reason} — 7 days to `), lineOf(res));
  }
});

test('the same step failing on two nights running makes it RED', () => {
  const twice = health(statusWorld(night('2026-10-17'), night('2026-10-18', { retain: 'failed:refused' }), tonight({ retain: 'failed:unavailable' })));
  assert.equal(twice.status, 20, twice.stdout + twice.stderr);
  assert.match(lineOf(twice), /^Memory \| health RED — retain failed 2 nights \(unavailable\) — /);
  const apart = health(statusWorld(night('2026-10-17', { retain: 'failed:unavailable' }), night('2026-10-18'), tonight({ retain: 'failed:unavailable' })));
  assert.equal(apart.status, 10, 'a good night between breaks the run');
  // Health's own failure went to the digest as RED the night it happened (step 8), so tonight's
  // health, which did run, adds nothing for it.
  const healthFailed = health(statusWorld(night('2026-10-18', { health: 'failed:no-line' }), tonight()));
  assert.equal(healthFailed.status, 0, healthFailed.stdout);
});

test('a missed night makes it AMBER, and three missed nights make it RED', () => {
  // The newest run is 49 hours old: last night's never ran.
  const stale = health(statusWorld(night('2026-10-16'), night('2026-10-17')));
  assert.equal(stale.status, 10, stale.stdout + stale.stderr);
  assert.match(lineOf(stale), /^Memory \| health AMBER — no nightly run for 1 night\(s\) — /);
  const staler = health(statusWorld(night('2026-10-15')));
  assert.equal(staler.status, 20, staler.stdout + staler.stderr);
  assert.match(lineOf(staler), /^Memory \| health RED — no nightly run for 3 night\(s\) — /);
  // Tonight ran, after a gap: the nights in between were missed.
  const gap = health(statusWorld(night('2026-10-17'), tonight()));
  assert.equal(gap.status, 10, gap.stdout + gap.stderr);
  assert.match(lineOf(gap), /^Memory \| health AMBER — no nightly run for 1 night\(s\) — /);
  const longGap = health(statusWorld(night('2026-10-15'), tonight()));
  assert.equal(longGap.status, 20, longGap.stdout + longGap.stderr);
  assert.match(lineOf(longGap), /^Memory \| health RED — no nightly run for 3 night\(s\) — /);
});

test('with --digest, a failed night reaches the digest as its AMBER or RED line', () => {
  const w = statusWorld(night('2026-10-17'), night('2026-10-18', { detector: 'failed:unavailable' }), tonight({ detector: 'failed:unavailable' }));
  const res = health(w, ['--digest']);
  assert.equal(res.status, 20, res.stdout + res.stderr);
  const lines = digestLines(w);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^- \[2026-10-20 05:00\] Memory \| health RED — detector failed 2 nights \(unavailable\) — /);
});

// Under --digest health judges one night, the job's <D>: rows for it, or AMBER. It never falls
// back to the last night that has rows (the 2026-10-20 re-review, round 3).
test('with --digest, a night with no rows of its own is AMBER, not the last good night', () => {
  // Last night's job ran but none of its records reached the log; the night before was clean.
  const w = statusWorld(night('2026-10-17'), night('2026-10-18'));
  const res = health(w, ['--digest', '--date', '2026-10-19']);
  assert.equal(res.status, 10, res.stdout + res.stderr);
  assert.match(lineOf(res), /^Memory \| health AMBER — nightly status not recorded — /);
  assert.equal(digestLines(w).length, 1);
  // Its night defaults to yesterday's date, the day that just ended.
  const dflt = statusWorld(night('2026-10-18'));
  const d = health(dflt, ['--digest'], { NOVA_NOW: '2026-10-20T03:55:00+08:00' });
  assert.equal(d.status, 10, d.stdout + d.stderr);
  assert.match(lineOf(d), /^Memory \| health AMBER — nightly status not recorded — /);
  // No status log at all is the same.
  const none = healthWorld('week', { notes: WEEK_NOTES });
  assert.match(lineOf(health(none, ['--digest', '--date', '2026-10-19'])), /^Memory \| health AMBER — nightly status not recorded — /);
  // The night's own rows judge it.
  const ok = statusWorld(night('2026-10-18'), tonight());
  assert.equal(health(ok, ['--digest', '--date', '2026-10-19']).status, 0);
  // /memory-health (no --digest) still reads the latest night it has.
  assert.equal(health(statusWorld(night('2026-10-18')), [], { NOVA_NOW: '2026-10-19T09:00:00+08:00' }).status, 0);
});

// ---------------------------------------------------------------------------
// The rulings sheet, the cues, dismissals and waiting findings
// ---------------------------------------------------------------------------

const sheetRulings = (n) => {
  const notes = {};
  for (let i = 1; i <= n; i++) {
    const slug = `fact-${String(i).padStart(3, '0')}`;
    notes[slug] = makeNote(slug, { kind: 'reference', type: 'reference', provenance: 'owner-stated', anchor: 'transcript', ruling: `fact number ${i} is how it is`, description: `Fact ${i}.`, ruled_at: new Date(Date.UTC(2026, 3, 1) + i * 3600 * 1000).toISOString() });
  }
  return notes;
};

test('the rulings sheet is measured, AMBER from 80% of a limit, and AMBER naming what it leaves out when over', () => {
  const under = health(world({ notes: sheetRulings(150) }));
  assert.equal(under.status, 0, under.stdout);
  assert.match(lineOf(under), /; rulings 150\/200 lines, [\d,]+\/12,000 tokens;/);
  const near = health(world({ notes: sheetRulings(165) }));
  assert.equal(near.status, 10, near.stdout);
  assert.match(lineOf(near), /^Memory \| health AMBER — rulings sheet is 82% full; route rulings to their files \(memory-garden\.md\) — /);
  const over = health(world({ notes: sheetRulings(203) }));
  assert.equal(over.status, 10, over.stdout);
  assert.match(lineOf(over), /^Memory \| health AMBER — rulings sheet is full: 3 ruling\(s\) left out \(pushed instead\) — /);
  assert.match(lineOf(over), /; rulings 203\/200 lines, [\d,]+\/12,000 tokens, 3 left out;/);
});

test('cues and review dismissals are counted for the week, and never as injections', () => {
  const w = world();
  const ev = (o) => appendFileSync(join(w.stateDir, 'memory-events.jsonl'), `${JSON.stringify({ ts: '2026-10-19T10:00:00+08:00', ...o })}\n`);
  ev({ type: 'cue', class: 'standing' });
  ev({ type: 'cue', class: 'repeat' });
  ev({ type: 'cue', class: 'repeat' });
  ev({ type: 'review-dismiss' });
  ev({ type: 'cue', class: 'standing', ts: '2026-10-01T10:00:00+08:00' });
  ev({ type: 'inject', entry: 'peer', session: 'abcd1234', slugs: ['a'], chars: 50 });
  const line = lineOf(health(w));
  assert.match(line, /; cues 3 \(standing 1, repeat 2\)$/);
  assert.match(line, /; review dismissed 1;/);
  assert.match(line, /; injections 1 \(peer 1\), 1 note\(s\), 50 chars;/);
});

test('review dismissals of security lines show their own count in the clause, at no new level', () => {
  const w = world();
  const ev = (o) => appendFileSync(join(w.stateDir, 'memory-events.jsonl'), `${JSON.stringify({ ts: '2026-10-19T10:00:00+08:00', ...o })}\n`);
  ev({ type: 'review-dismiss', security: false });
  ev({ type: 'review-dismiss', security: true });
  ev({ type: 'review-dismiss', security: false });
  ev({ type: 'review-dismiss' });
  ev({ type: 'review-dismiss', security: true, ts: '2026-10-01T10:00:00+08:00' });
  const res = health(w);
  assert.equal(res.status, 0, res.stdout);
  assert.match(lineOf(res), /; review dismissed 4 \(1 security\);/);
});

test('a finding left in memory-missed.md more than a day after its night turns the line AMBER', () => {
  const w = world();
  writeFileSync(join(w.stateDir, 'memory-missed.md'), [
    '# Missed saves', '', '## 2026-10-18', '',
    '- missed [e-11111111-222222222222] "Copy Lena on anything about the budget"', '  → memory (subject school-fete)',
    '- repeat [e-11111111-333333333333] "Rapid Vans is gone for good"', '  → sharpen [rapid-vans](rapid-vans.md)',
    '', '## 2026-10-19', '',
    '- missed [e-11111111-444444444444] "Write like me, warm first"', '  → memory (subject writing)', '',
  ].join('\n'));
  const row = (date, processedAt, delivered = null) => JSON.stringify({ date, processed_at: processedAt, delivered_at: delivered, rounds: 2,
    // Counts kept at zero so the alert stays out of the way: the list, not the ledger, holds the findings.
    verdicts: { saved: 0, governed: 0, late: 0, missed: 0, repeat: 0, contradicts: 0, 'one-off': 2 }, injections: { relevant: 0, irrelevant: 0 }, rejected: 0 });
  writeFileSync(join(w.stateDir, 'memory-verdicts.jsonl'), [
    row('2026-10-18', '2026-10-19T03:50:00+08:00'), // 25 hours before now: waiting too long
    row('2026-10-19', '2026-10-20T03:50:00+08:00'), // an hour before now: fine
  ].join('\n') + '\n');
  const res = health(w);
  assert.equal(res.status, 10, res.stdout);
  assert.match(lineOf(res), /^Memory \| health AMBER — memory-missed\.md has 2 finding\(s\) waiting more than a day; save or dismiss them — /);
  // Delivered (consumed) rows wait for nothing.
  writeFileSync(join(w.stateDir, 'memory-verdicts.jsonl'), row('2026-10-18', '2026-10-19T03:50:00+08:00', '2026-10-19T08:00:00+08:00') + '\n');
  assert.doesNotMatch(lineOf(health(w)), /waiting more than a day/);
});
