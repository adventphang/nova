// memory-source-check.test.mjs — saving tells Nova where the rule should live.
// Run: node --test state/hooks/memory-source-check.test.mjs
//
// Drives `apply.mjs --remember` as a process against a throwaway store, state folder and Nova
// repo, through the env overrides in formats §1.2, and asserts only on what it prints.
// The contract is formats §3.3–§3.4: after the gates, every written or dry-run save prints a
// `source-check: <path>:<line>` line for each file line whose text may contradict the new rule,
// and a `similar-note: <slug> (<kind>, <status>)` line for each note it may duplicate.
// The fixture repo is built here, with invented names; nothing reads the real one.
// node:test + node:assert only.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { world, run, saveInput, makeNote } from './memory-test-world.mjs';

// Writes `files` ({ 'relative/path': text }) under `root`.
function tree(root, files) {
  for (const [rel, text] of Object.entries(files)) {
    const path = join(root, rel);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  }
}

// A world with a fixture Nova repo at the root the world points at.
function sourceWorld({ repo = {}, notes = {} } = {}) {
  const w = world({ notes });
  tree(w.env.NOVA_REPO_DIR, repo);
  return w;
}

const remember = (w, input, extra = []) => run(w, ['--remember', '-', '--date', '2026-10-19', ...extra], input);
const lines = (stdout, prefix) => stdout.split('\n').filter((l) => l.startsWith(prefix));

// The rhythm procedure hard-codes the old meeting day on line 6.
const RHYTHM = [
  '# Calendar rhythm',
  '',
  'Each morning, read the day ahead and flag clashes.',
  '',
  '## Fixed meetings',
  '- Peer forum (choir-style group): the third Wednesday of each month, 08:00 to 12:00.',
  '- Board review: the last Friday of each quarter.',
  '',
].join('\n');

// --- the choir fixture ------------------------------------------------------------

test('a ruling that contradicts a hard-coded procedure line returns that file and line', () => {
  const w = sourceWorld({
    repo: {
      'procedures/calendar-rhythm.md': RHYTHM,
      'procedures/finance-digest.md': '# Finance digest\n\nSum the week and send it on Monday.\n',
    },
  });
  const res = remember(w, saveInput('peer-forum-day', {
    rule: 'The peer forum (the choir) now meets on the first Thursday of each month, not the third Wednesday',
    kind: 'reference', subject: 'calendar-rhythm', routed_to: 'procedures/calendar-rhythm.md',
  }));
  assert.equal(res.status, 0, res.stdout);
  assert.match(res.stdout, /^remember: saved peer-forum-day \(add\) as reference, self$/m);
  assert.deepEqual(lines(res.stdout, 'source-check:'), ['source-check: procedures/calendar-rhythm.md:6']);
});

test('a sentence wrapped across two lines is found, and reported once, at its first line', () => {
  const w = sourceWorld({
    repo: {
      'MANUAL.md': [
        '# Manual',
        '',
        '- **Invoices.** Create the Northwind invoices on their go-word per batch, then',
        '  authorise them only on their Telegram word naming the numbers.',
        '',
      ].join('\n'),
    },
  });
  const res = remember(w, saveInput('invoices-authorise-by-voice', {
    rule: 'Northwind invoices may be authorised by voice once the owner reads the numbers back',
    subject: 'northwind-billing', routed_to: 'procedures/northwind-billing.md',
  }));
  assert.equal(res.status, 0, res.stdout);
  assert.deepEqual(lines(res.stdout, 'source-check:'), ['source-check: MANUAL.md:3']);
});

// --- containment ---------------------------------------------------------------------------

const STALE = 'Choir peer forum: third Wednesday of each month.';
const FORUM_SAVE = saveInput('peer-forum-day', {
  rule: 'The Choir peer forum now meets on the first Thursday of each month, not the third Wednesday',
  kind: 'reference', subject: 'calendar-rhythm', routed_to: 'procedures/calendar-rhythm.md',
});

test('source-check reads every root: procedures, skills, commands, the Manual and the Directive', () => {
  const w = sourceWorld({
    repo: {
      'procedures/calendar-rhythm.md': `# Rhythm\n${STALE}\n`,
      '.claude/skills/briefing/SKILL.md': `# Briefing\n${STALE}\n`,
      '.claude/commands/agenda.md': `${STALE}\n`,
      'MANUAL.md': `# Manual\n\n${STALE}\n`,
      'CLAUDE.md': `${STALE}\n`,
    },
  });
  const res = remember(w, FORUM_SAVE);
  assert.equal(res.status, 0, res.stdout);
  assert.deepEqual(lines(res.stdout, 'source-check:').sort(), [
    'source-check: .claude/commands/agenda.md:1',
    'source-check: .claude/skills/briefing/SKILL.md:2',
    'source-check: CLAUDE.md:1',
    'source-check: MANUAL.md:3',
    'source-check: procedures/calendar-rhythm.md:2',
  ]);
  assert.doesNotMatch(res.stdout, /third Wednesday of each month/, 'no file text reaches the output');
});

test('source-check never reports a file outside the roots, nor one reached through a link', () => {
  const w = sourceWorld({
    repo: {
      'procedures/calendar-rhythm.md': `# Rhythm\n${STALE}\n`,
      'state/watches/rhythm.json': `{"note": "${STALE}"}\n`,
      'docs/rhythm.md': `${STALE}\n`,
      'README.md': `${STALE}\n`,
      'procedures/.hidden/rhythm.md': `${STALE}\n`,
    },
  });
  // A folder wholly outside the roots, reachable only through a junction planted inside one.
  const outside = join(w.root, 'elsewhere');
  tree(outside, { 'secret-plan.md': `${STALE}\n` });
  symlinkSync(outside, join(w.env.NOVA_REPO_DIR, 'procedures', 'linked'), 'junction');

  const res = remember(w, FORUM_SAVE);
  assert.equal(res.status, 0, res.stdout);
  assert.deepEqual(lines(res.stdout, 'source-check:'), ['source-check: procedures/calendar-rhythm.md:2']);
  assert.doesNotMatch(res.stdout, /linked|secret-plan|elsewhere|state\/|docs\/|README|raw\/|hidden/);
});

test('a rule or file line holding a word such as "constructor" is still checked', () => {
  const w = sourceWorld({
    repo: { 'procedures/site-visits.md': '# Site visits\n\nThe constructor walks the Example Tower site every Tuesday.\n' },
  });
  const res = remember(w, saveInput('site-walk-day', {
    rule: 'The constructor now walks the Example Tower site on Fridays, not Tuesdays',
    subject: 'site-visits', routed_to: 'procedures/site-visits.md',
  }));
  assert.equal(res.status, 0, res.stdout);
  assert.deepEqual(lines(res.stdout, 'source-check:'), ['source-check: procedures/site-visits.md:3']);
});

test('no roots on disk: the save still succeeds, with no source-check lines', () => {
  const w = world();
  const res = remember(w, saveInput('peer-forum-day', {
    rule: 'The peer forum now meets on the first Thursday of each month',
  }));
  assert.equal(res.status, 0, res.stdout);
  assert.match(res.stdout, /^remember: saved peer-forum-day \(add\) as lesson, self$/m);
  assert.deepEqual(lines(res.stdout, 'source-check:'), []);
  assert.ok(w.has('peer-forum-day'));
});

test('a rule that no file mentions prints no source-check lines', () => {
  const w = sourceWorld({ repo: { 'procedures/calendar-rhythm.md': RHYTHM } });
  const res = remember(w, saveInput('ledger-colours', {
    rule: 'Ledger charts use teal for income and amber for spend', subject: 'household-budget',
  }));
  assert.equal(res.status, 0, res.stdout);
  assert.deepEqual(lines(res.stdout, 'source-check:'), []);
});

// --- similar notes -------------------------------------------------------------------------

test('a save on a subject with an existing note lists that note as a candidate update', () => {
  const w = sourceWorld({
    notes: {
      'forum-prep-brief': makeNote('forum-prep-brief', { subject: 'calendar-rhythm', kind: 'commitment', valid_until: '2026-12-31', description: 'Send the forum prep brief two days ahead' }),
      'old-forum-day': makeNote('old-forum-day', { subject: 'calendar-rhythm', status: 'superseded', description: 'Forum is the third Wednesday' }),
      'unrelated-note': makeNote('unrelated-note', { subject: 'household-budget', description: 'Ledger refresh runs on the 20th' }),
    },
  });
  const res = remember(w, saveInput('peer-forum-day', {
    rule: 'The peer forum now meets on the first Thursday of each month', subject: 'calendar-rhythm',
  }));
  assert.equal(res.status, 0, res.stdout);
  assert.deepEqual(lines(res.stdout, 'similar-note:'), ['similar-note: forum-prep-brief (commitment, active)']);
});

test('a note on another subject that says the same thing is listed as a near match', () => {
  const w = sourceWorld({
    notes: {
      'peer-forum-meeting-day': makeNote('peer-forum-meeting-day', { subject: 'choir', kind: 'reference', description: 'The peer forum meets on the third Wednesday of each month' }),
      // The rest of a store, so the ranker's word weights mean something.
      'ledger-refresh': makeNote('ledger-refresh', { subject: 'household-budget', description: 'Budget refresh runs on the 20th of each month' }),
      'drafts-only-mailbox': makeNote('drafts-only-mailbox', { subject: 'mail', description: "The owner's own mailbox is drafts only; never send from it" }),
      'british-spelling': makeNote('british-spelling', { subject: 'writing', description: 'Write in British English in everything the owner reads' }),
      'media-server-port': makeNote('media-server-port', { subject: 'home-network', kind: 'reference', description: 'The media server listens on the home network only' }),
      'quiet-cron-runs': makeNote('quiet-cron-runs', { subject: 'crons', description: 'A cron run that filed nothing stays silent' }),
    },
  });
  const res = remember(w, saveInput('peer-forum-day', {
    rule: 'The peer forum now meets on the first Thursday of each month', subject: 'calendar-rhythm',
  }));
  assert.equal(res.status, 0, res.stdout);
  assert.deepEqual(lines(res.stdout, 'similar-note:'), ['similar-note: peer-forum-meeting-day (reference, active)']);
});

test('an update does not list the note it is updating', () => {
  const w = sourceWorld({
    notes: { 'peer-forum-day': makeNote('peer-forum-day', { subject: 'calendar-rhythm', description: 'The peer forum meets on the third Wednesday' }) },
  });
  const res = remember(w, saveInput('peer-forum-day', {
    rule: 'The peer forum now meets on the first Thursday of each month', subject: 'calendar-rhythm',
  }));
  assert.equal(res.status, 0, res.stdout);
  assert.match(res.stdout, /^remember: saved peer-forum-day \(update\)/m);
  assert.deepEqual(lines(res.stdout, 'similar-note:'), []);
});

// --- when the checks run -----------------------------------------------------------------

test('--dry-run prints the checks after the saved line, and writes nothing', () => {
  const w = sourceWorld({
    repo: { 'procedures/calendar-rhythm.md': RHYTHM },
    notes: { 'forum-prep-brief': makeNote('forum-prep-brief', { subject: 'calendar-rhythm' }) },
  });
  const res = remember(w, saveInput('peer-forum-day', {
    rule: 'The peer forum (the choir) now meets on the first Thursday of each month, not the third Wednesday',
    subject: 'calendar-rhythm', routed_to: 'procedures/calendar-rhythm.md',
  }), ['--dry-run']);
  assert.equal(res.status, 0, res.stdout);
  assert.deepEqual(res.stdout.trim().split('\n'), [
    'remember: saved peer-forum-day (add) as lesson, self [dry-run, nothing written]',
    'source-check: procedures/calendar-rhythm.md:6',
    'similar-note: forum-prep-brief (lesson, active)',
  ]);
  assert.equal(w.has('peer-forum-day'), false);
});

// --- the command text ----------------------------------------------------------------------

test('/remember lists the save triggers, the routing destinations and how to read the checks', () => {
  const text = readFileSync(join(import.meta.dirname, '..', '..', '.claude', 'commands', 'remember.md'), 'utf8');
  for (const trigger of [/\*\*correction\*\*/, /\*\*"X is not Y"\*\*/, /\*\*person\*\*, a role or an alias/,
    /\*\*date or fact fix\*\*/, /\*\*standing habit\*\*/, /\*\*preference shown in (?:their|the owner's) edits\*\*/]) {
    assert.match(text, trigger);
  }
  assert.match(text, /approval belongs in `APPROVALS\.md`.*never in a note/s);
  for (const destination of [/procedure or skill/, /`MANUAL\.md`/, /\| `memory` \|/]) {
    assert.match(text, destination);
  }
  assert.match(text, /`source-check: <path>:<line>`/);
  assert.match(text, /`similar-note: <slug> \(<kind>, <status>\)`/);
});

test('a refused save prints no checks', () => {
  const w = sourceWorld({ repo: { 'procedures/calendar-rhythm.md': RHYTHM } });
  const res = remember(w, saveInput('peer-forum-day', {
    rule: 'The peer forum (the choir) now meets on the first Thursday, not the third Wednesday', kind: 'no-such-kind',
  }));
  assert.equal(res.status, 3, res.stdout);
  assert.match(res.stdout, /^remember: NOT saved/m);
  assert.doesNotMatch(res.stdout, /source-check:|similar-note:/);
});
