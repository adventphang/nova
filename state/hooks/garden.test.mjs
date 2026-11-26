// garden.test.mjs — the gardener's code jobs (state/hooks/garden.mjs, formats §12.3)
// and the applier's itemised ops behind them (`apply.mjs --garden`).
// Run: node --test state/hooks/garden.test.mjs  (or: node state/hooks/test-all.mjs)
//
// Every entrypoint runs as its own process against a throwaway world (memory-test-world.mjs): a
// store, a state folder and Nova's repo with a `main` branch. Each job has
// its own fixture notes, and each test asserts only on what a process prints and writes: the
// notes, MEMORY.md, the store's commits, state/memory-garden.md, the retire queue and the events
// log. The clock is NOVA_NOW, set to the night after the gardened day. Every name is invented.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';

import { world, run, makeNote, liveRepo } from './memory-test-world.mjs';


// The gardened day, and the night after it, when the cron runs.
const D = '2026-10-19';
const TODAY = '2026-10-20';
const at = (date, hhmm = '12:00') => {
  const [y, m, d] = date.split('-').map(Number);
  const [h, mi] = hhmm.split(':').map(Number);
  return new Date(y, m - 1, d, h, mi);
};
const NIGHT = at(TODAY, '03:42').toISOString();

function garden(w, args = [], env = {}) {
  return run(w, ['--date', D, ...args], undefined, { script: 'garden.mjs', env: { NOVA_NOW: NIGHT, ...env } });
}
function applyGarden(w, ops, args = [], env = {}) {
  return run(w, ['--garden', '-', '--date', D, ...args], { date: D, ops }, { env: { NOVA_NOW: NIGHT, ...env } });
}

const status = (text) => (text.match(/^ {2}status: (\S+)/m) || [])[1];
const descriptionOf = (text) => (text.match(/^description: (.*)$/m) || [])[1];
const flags = (w) => w.state('memory-garden.md');
const queueRows = (w) => w.state('memory-retire-queue.jsonl').split('\n').filter(Boolean).map((l) => JSON.parse(l));

// git with a fixed date, so commit order against a note's `updated` is the test's choice.
function gitAt(dir, when, ...args) {
  const iso = when.toISOString();
  const r = spawnSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.test', ...args], {
    encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso },
  });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

// Nova's repo in the world, on `main`, with `files` ({path: text}) committed at `when`.
function novaRepo(w, when, files) {
  const dir = w.env.NOVA_REPO_DIR;
  if (!existsSync(join(dir, '.git'))) {
    mkdirSync(dir, { recursive: true });
    gitAt(dir, when, 'init', '-q', '-b', 'main');
  }
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
    gitAt(dir, when, 'add', '--', path);
  }
  gitAt(dir, when, 'commit', '-q', '-m', 'procedures: fixture change');
  return gitAt(dir, when, 'rev-parse', 'HEAD');
}

// ---------------------------------------------------------------------------
// Expiry
// ---------------------------------------------------------------------------

test('a note past its valid_until is marked expired, never deleted, in one memory-garden commit', () => {
  const w = world({
    repo: true,
    notes: {
      'q4-hiring-call': makeNote('q4-hiring-call', { kind: 'commitment', valid_until: '2026-10-18', description: 'Decide the Q4 hiring plan with the owner.' }),
      'board-pack-due': makeNote('board-pack-due', { kind: 'commitment', valid_until: TODAY, description: 'Board pack due.' }),
      'standing-pinned-offer': makeNote('standing-pinned-offer', {
        kind: 'commitment', provenance: 'owner-stated', ruling: 'hold the offer open until the end of the week', anchor: 'transcript',
        pinned: 'true', valid_until: '2026-10-17', description: 'Hold the vendor offer open.',
      }),
    },
  });
  const r = garden(w);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.doesNotMatch(r.stdout, /REFUSED/, 'the gardener proposes only ops the applier accepts');
  assert.ok(w.has('q4-hiring-call'), 'the expired note stays on disk');
  assert.equal(status(w.note('q4-hiring-call')), 'expired');
  assert.match(w.note('q4-hiring-call'), /^ {2}updated: 2026-10-19$/m);
  assert.equal(status(w.note('board-pack-due')), 'active', 'a note valid until today has not passed');
  assert.equal(status(w.note('standing-pinned-offer')), 'expired', 'a pinned ruling expires by its own end date');
  assert.doesNotMatch(w.index(), /standing-pinned-offer/);
  assert.deepEqual(w.events().filter((e) => e.type === 'expire').map((e) => e.slug).sort(), ['q4-hiring-call', 'standing-pinned-offer']);
  assert.equal(w.git('log', '-1', '--format=%s'), 'memory-garden: 2 change(s) 2026-10-19');
  assert.deepEqual(w.git('show', '--name-only', '--format=', 'HEAD').split('\n').sort(), ['MEMORY.md', 'RULINGS.md', 'q4-hiring-call.md', 'standing-pinned-offer.md']);
});

test('the applier refuses an EXPIRE for a note not yet past its valid_until, and writes nothing', () => {
  const w = world({
    notes: {
      'board-pack-due': makeNote('board-pack-due', { kind: 'commitment', valid_until: TODAY }),
      'standing-rule': makeNote('standing-rule', { kind: 'core', provenance: 'owner-stated', ruling: 'always put the amount in GBP first', anchor: 'transcript' }),
    },
  });
  const before = [w.note('board-pack-due'), w.note('standing-rule')];
  const r = applyGarden(w, [{ op: 'EXPIRE', slug: 'board-pack-due' }, { op: 'EXPIRE', slug: 'standing-rule' }]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /REFUSED EXPIRE board-pack-due — /);
  assert.match(r.stdout, /REFUSED EXPIRE standing-rule — /);
  assert.deepEqual([w.note('board-pack-due'), w.note('standing-rule')], before);
  assert.equal(w.events().filter((e) => e.type === 'expire').length, 0);
});

test('a dry run prints the changes and writes nothing', () => {
  const w = world({ notes: { 'q4-hiring-call': makeNote('q4-hiring-call', { kind: 'commitment', valid_until: '2026-10-18' }) } });
  const before = w.note('q4-hiring-call');
  const r = garden(w, ['--dry-run']);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^EXPIRE q4-hiring-call$/m);
  assert.equal(w.note('q4-hiring-call'), before);
  assert.equal(w.state('memory-garden.md'), '');
  assert.equal(w.state('memory-events.jsonl'), '');
});

// ---------------------------------------------------------------------------
// Boilerplate and links
// ---------------------------------------------------------------------------

test('provenance boilerplate is stripped from a description, leaving updated alone', () => {
  const w = world({
    notes: {
      'amounts-in-gbp': makeNote('amounts-in-gbp', { description: 'Owner ruling 2026-03-02 (Telegram 1234): Give amounts in GBP first.' }),
      'digest-tone': makeNote('digest-tone', { description: "the owner's correction 5 Oct 2026: Keep the digest to five lines.", updated: '2026-10-05' }),
      'plain-hook': makeNote('plain-hook', { description: 'The owner prefers short replies.' }),
    },
  });
  const plain = w.note('plain-hook');
  const r = garden(w);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(descriptionOf(w.note('amounts-in-gbp')), 'Give amounts in GBP first.');
  assert.equal(descriptionOf(w.note('digest-tone')), 'Keep the digest to five lines.');
  assert.match(w.note('digest-tone'), /^ {2}updated: 2026-10-05$/m, 'a strip changes no rule, so the note keeps its date');
  assert.equal(w.note('plain-hook'), plain);
  assert.deepEqual(w.events().filter((e) => e.type === 'strip').map((e) => e.slug).sort(), ['amounts-in-gbp', 'digest-tone']);
});

test('the applier refuses a STRIP that rewords the hook, and a FIX_LINK to a note that does not exist', () => {
  const w = world({
    notes: {
      'amounts-in-gbp': makeNote('amounts-in-gbp', { description: 'Owner ruling 2026-03-02 (Telegram 1234): Give amounts in GBP first.' }),
      linker: makeNote('linker', { body: 'See [[gone-note]].' }),
    },
  });
  const before = [w.note('amounts-in-gbp'), w.note('linker')];
  const r = applyGarden(w, [
    { op: 'STRIP', slug: 'amounts-in-gbp', description: 'Give amounts in USD first.' },
    { op: 'FIX_LINK', slug: 'linker', from: 'gone-note', to: 'never-was' },
  ]);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^REFUSED STRIP amounts-in-gbp — the new description must be the old one with its boilerplate prefix removed$/m);
  assert.match(r.stdout, /^REFUSED FIX_LINK linker gone-note -> never-was — never-was does not exist$/m);
  assert.deepEqual([w.note('amounts-in-gbp'), w.note('linker')], before);
});

test('malformed ops are refused whole', () => {
  const w = world({ notes: { 'q4-hiring-call': makeNote('q4-hiring-call', { kind: 'commitment', valid_until: '2026-10-18' }) } });
  const r = run(w, ['--garden', '-', '--date', D], '{"ops": [', { env: { NOVA_NOW: NIGHT } });
  assert.equal(r.status, 1);
  assert.equal(status(w.note('q4-hiring-call')), 'active');
});

test('a link to a renamed note is pointed at its new name; a link to nothing is flagged', () => {
  const w = world({
    repo: true,
    notes: {
      'old-name': makeNote('old-name', { description: 'The note that moves.' }),
      linker: makeNote('linker', { body: 'See [[old-name]], [[old-name|that note]] and [the note](old-name.md); also [[ghost-note]].\nRun [[month-end]]; write links as `[[link]]`.' }),
    },
  });
  novaRepo(w, at('2026-10-01'), { 'procedures/month-end.md': '# Month end\n' });
  w.git('mv', 'old-name.md', 'new-name.md');
  w.git('commit', '-q', '-m', 'remember: rename');
  const r = garden(w);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const body = w.note('linker');
  assert.match(body, /See \[\[new-name\]\], \[\[new-name\|that note\]\] and \[the note\]\(new-name\.md\); also \[\[ghost-note\]\]\./);
  assert.match(flags(w), /^## Links$/m);
  assert.match(flags(w), /^- \[linker\]\(linker\.md\) links to \[\[ghost-note\]\], which doesn't exist$/m);
  assert.doesNotMatch(flags(w), /old-name/);
  assert.doesNotMatch(flags(w), /month-end|\[\[link\]\]/, 'a procedure by that name, or a link inside code, is not dangling');
  assert.equal(w.git('log', '-1', '--format=%s'), 'memory-garden: 1 change(s) 2026-10-19');
});

// ---------------------------------------------------------------------------
// Flags for Nova
// ---------------------------------------------------------------------------

test('a note past review_after is flagged under Review due; a note before it is not', () => {
  const w = world({
    notes: {
      'vpn-endpoint': makeNote('vpn-endpoint', { kind: 'reference', type: 'reference', review_after: '2026-10-01' }),
      'fresh-reference': makeNote('fresh-reference', { kind: 'reference', type: 'reference', review_after: '2026-12-30' }),
    },
  });
  const r = garden(w);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(flags(w), /^# Memory garden, 2026-10-19$/m);
  assert.match(flags(w), /^## Review due$/m);
  assert.match(flags(w), /^- \[vpn-endpoint\]\(vpn-endpoint\.md\) review was due 2026-10-01 \(reference, self\)$/m);
  assert.doesNotMatch(flags(w), /fresh-reference/);
});

test('core rulings the budget leaves out of MEMORY.md are flagged under Core budget', () => {
  const notes = {};
  for (let i = 1; i <= 31; i++) {
    const slug = `rule-${String(i).padStart(2, '0')}`;
    notes[slug] = makeNote(slug, { kind: 'core', provenance: 'owner-stated', ruling: `keep rule number ${i} in mind`, anchor: 'transcript', description: `Rule ${i}.` });
  }
  const w = world({ notes });
  const r = garden(w);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(flags(w), /^## Core budget$/m);
  assert.match(flags(w), /^- \[rule-31\]\(rule-31\.md\) is left out of MEMORY\.md, so the rulings sheet \(RULINGS\.md\) carries it$/m);
  assert.doesNotMatch(flags(w), /rule-30\]/);
});

test('a commitment the core budget leaves out goes to push; a ruling the sheet leaves out is flagged under its own budget', () => {
  const notes = {};
  for (let i = 1; i <= 30; i++) {
    const slug = `rule-${String(i).padStart(2, '0')}`;
    notes[slug] = makeNote(slug, { kind: 'core', provenance: 'owner-stated', ruling: `keep rule number ${i} in mind`, anchor: 'transcript', description: `Rule ${i}.` });
  }
  notes['late-ask'] = makeNote('late-ask', { kind: 'commitment', provenance: 'owner-stated', ruling: 'get the venue booked for us please', anchor: 'transcript', valid_until: '2026-12-01', description: 'Book the venue.' });
  for (let i = 1; i <= 201; i++) {
    const slug = `fact-${String(i).padStart(3, '0')}`;
    notes[slug] = makeNote(slug, { kind: 'reference', provenance: 'owner-stated', ruling: `fact number ${i} is how it is`, anchor: 'transcript', description: `Fact ${i}.`, ruled_at: new Date(Date.UTC(2026, 3, 1) + i * 3600 * 1000).toISOString() });
  }
  const w = world({ notes });
  const r = garden(w);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(flags(w), /^- \[late-ask\]\(late-ask\.md\) is left out of MEMORY\.md, so push carries it$/m);
  assert.match(flags(w), /^## Rulings sheet budget$/m);
  assert.match(flags(w), /^- \[fact-001\]\(fact-001\.md\) is left out of RULINGS\.md, so push carries it$/m, 'the oldest is left out');
  assert.doesNotMatch(flags(w), /\[fact-201\]/);
});

test("a ruling on the sheet whose file doesn't hold it yet is listed for routing; once the file holds it, it is queued instead", () => {
  const ruling = (o = {}) => digestNote('amounts-ruling', { provenance: 'owner-stated', ruling: 'GBP is how my brain reads numbers', anchor: 'transcript', kind: 'reference', ...o });
  const w = world({ notes: {
    'amounts-ruling': ruling(),
    'own-amounts': digestNote('own-amounts', { subject: 'amounts-own' }),
    'memory-ruling': makeNote('memory-ruling', { kind: 'reference', provenance: 'owner-stated', ruling: 'this one lives in memory only', anchor: 'transcript', description: 'A ruling no file should hold.' }),
  } });
  novaRepo(w, at('2026-10-01'), { [DIGEST]: digestFile('Keep the layout plain.') });
  assert.equal(garden(w).status, 0);
  assert.match(flags(w), /^## Route a ruling to its file$/m);
  assert.match(flags(w), new RegExp(`^- \\[amounts-ruling\\]\\(amounts-ruling\\.md\\) → ${DIGEST.replace(/[.]/g, '\\.')}$`, 'm'));
  assert.doesNotMatch(flags(w), /own-amounts|memory-ruling/, "only the owner's rulings routed to a file in her repo");
  novaRepo(w, at('2026-10-15'), { [DIGEST]: digestFile('- When showing an amount, give it in GBP first, then USD.') });
  assert.equal(garden(w).status, 0);
  assert.doesNotMatch(flags(w), /Route a ruling/);
  assert.deepEqual(queueRows(w).map((row) => row.note).sort(), ['amounts-ruling', 'own-amounts']);
});

test('a night with nothing to flag empties the flags file', () => {
  const w = world({ notes: { 'plain-hook': makeNote('plain-hook') } });
  writeFileSync(join(w.stateDir, 'memory-garden.md'), '# Memory garden, 2026-10-18\n\n## Links\n\n- stale\n');
  const r = garden(w);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(flags(w), '');
});

// ---------------------------------------------------------------------------
// Governing files: the retire queue and contradictions
// ---------------------------------------------------------------------------

const DIGEST = 'procedures/finance-digest.md';
const GBP_RULE = 'When showing the owner an amount, give it in GBP first, then USD.';
const digestNote = (slug, o = {}) => makeNote(slug, { description: GBP_RULE, subject: 'amounts', routed_to: DIGEST, updated: '2026-10-10', ...o });
const digestFile = (line) => `# Finance digest\n\nSend it each morning.\n\n${line}\n\nClose with the totals.\n`;

test('a note its governing file now holds becomes a retire-queue row, not a direct edit, and only once', () => {
  const w = world({ repo: true, notes: { 'amounts-in-gbp': digestNote('amounts-in-gbp') } });
  novaRepo(w, at('2026-10-01'), { [DIGEST]: digestFile('Keep the layout plain.') });
  const fix = novaRepo(w, at('2026-10-15'), { [DIGEST]: digestFile('- When showing an amount, give it in GBP first, then USD.') });
  const before = w.note('amounts-in-gbp');
  const reason = `garden: ${DIGEST} now holds the rule, at ${DIGEST}:5: ${GBP_RULE}`;
  const r = garden(w);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(w.note('amounts-in-gbp'), before, 'the gardener never retires the note itself');
  assert.deepEqual(queueRows(w), [{ date: D, note: 'amounts-in-gbp', reason, superseded_by_commit: fix }]);
  assert.doesNotMatch(flags(w), /amounts-in-gbp/);
  garden(w);
  assert.equal(queueRows(w).length, 1, 'a row already queued is not queued again');

  // The consolidation's retire step then applies the row through the applier's own checks.
  const taken = join(w.stateDir, `.memory-retire-queue.${D}.taken.jsonl`);
  renameSync(join(w.stateDir, 'memory-retire-queue.jsonl'), taken);
  const deltas = join(w.stateDir, `.consolidate-deltas.${D}.json`);
  writeFileSync(deltas, JSON.stringify([{ op: 'DELETE', target_slug: 'amounts-in-gbp', rule_text: GBP_RULE, reason, superseded_by_commit: fix }]));
  const applied = run(w, ['--deltas', deltas, '--retire-queue', taken, '--date', D]);
  assert.match(applied.stdout, /^apply: retired 1: amounts-in-gbp$/m, applied.stdout);
  assert.equal(status(w.note('amounts-in-gbp')), 'superseded');
  assert.ok(w.git('log', '-1', '--format=%B').includes(`- amounts-in-gbp: ${reason}`), 'the retirement commit shows where the rule now lives');
});

test('a note whose governing file now says something different is flagged for the Night loop, not retired', () => {
  const w = world({
    notes: {
      'amounts-in-gbp': digestNote('amounts-in-gbp'),
      'resend-late-digest': digestNote('resend-late-digest', { description: 'When the digest is late, never resend the whole digest to Finance.', subject: 'finance-digest' }),
    },
  });
  novaRepo(w, at('2026-10-01'), { [DIGEST]: digestFile('Keep the layout plain.') });
  const change = novaRepo(w, at('2026-10-15'), {
    [DIGEST]: digestFile('- When showing an amount, give it in USD only.\n\nWhen the digest is late, resend the whole digest to Finance.'),
  });
  const r = garden(w);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(queueRows(w).length, 0);
  const f = flags(w);
  assert.match(f, /^## Contradicts a file$/m);
  assert.match(f, new RegExp(`^- \\[amounts-in-gbp\\]\\(amounts-in-gbp\\.md\\) → ${DIGEST}:5 \\(changed in ${change.slice(0, 7)}, after the note\\)$`, 'm'));
  assert.match(f, new RegExp(`^- \\[resend-late-digest\\]\\(resend-late-digest\\.md\\) → ${DIGEST}:7 \\(changed in ${change.slice(0, 7)}, after the note\\)$`, 'm'), 'the same words with the opposite sense differ');
  assert.equal(status(w.note('amounts-in-gbp')), 'active');
});

test("a governed ruling of the owner's is queued like any note; a pinned note is never queued", () => {
  const w = world({
    notes: {
      'amounts-ruling': digestNote('amounts-ruling', { provenance: 'owner-stated', ruling: 'GBP is how my brain reads numbers', anchor: 'transcript' }),
      'amounts-pinned': digestNote('amounts-pinned', { pinned: 'true' }),
    },
  });
  novaRepo(w, at('2026-10-01'), { [DIGEST]: digestFile('Keep the layout plain.') });
  const fix = novaRepo(w, at('2026-10-15'), { [DIGEST]: digestFile('- When showing an amount, give it in GBP first, then USD.') });
  const r = garden(w);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(queueRows(w).map((row) => [row.note, row.superseded_by_commit]), [['amounts-ruling', fix]], 'files govern, rulings included');
  assert.equal(status(w.note('amounts-ruling')), 'active', 'the queue retires it, not the gardener');
  assert.doesNotMatch(flags(w), /amounts-/);
});

test('a file line older than the note, or not committed, decides nothing', () => {
  const w = world({ notes: { 'amounts-in-gbp': digestNote('amounts-in-gbp') } });
  novaRepo(w, at('2026-10-05'), { [DIGEST]: digestFile('- When showing an amount, give it in GBP first, then USD.') });
  const other = 'procedures/payroll.md';
  writeFileSync(join(w.store, 'payroll-gbp.md'), digestNote('payroll-gbp', { routed_to: other }));
  novaRepo(w, at('2026-10-05'), { [other]: '# Payroll\n' });
  writeFileSync(join(w.env.NOVA_REPO_DIR, other), '# Payroll\n\n- When showing an amount, give it in GBP first, then USD.\n');
  const r = garden(w);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(queueRows(w).length, 0);
  assert.equal(flags(w), '');
});

// ---------------------------------------------------------------------------
// The live store
// ---------------------------------------------------------------------------

test('a test override is refused against the live store, before anything is read or written', () => {
  const w = liveRepo();
  writeFileSync(join(w.store, 'q4-hiring-call.md'), makeNote('q4-hiring-call', { kind: 'commitment', valid_until: '2026-10-18' }));
  const r = w.run(['--date', D], undefined, { script: 'garden.mjs', env: { NOVA_NOW: NIGHT } });
  assert.equal(r.status, 3, r.stdout + r.stderr);
  assert.match(r.stdout, /^refused: test overrides cannot reach the live store \(.*NOVA_NOW.*\)$/m);
  assert.equal(status(readFileSync(join(w.store, 'q4-hiring-call.md'), 'utf8')), 'active');
});
