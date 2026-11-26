// ledger.test.mjs — Nova's ledger of open loops (contract: the header of ops/ledger/ledger.mjs): the CLI run as its
// own process against a throwaway store, the validator it exports, the field guards, the write path (atomic, under a
// lock), and where the store is kept out of git.
// Run: node --test state/hooks/ledger.test.mjs   (or: node state/hooks/test-all.mjs)
//
// Every case uses a scratch store (NOVA_LEDGER_FILE) with a lock of its own beside it, and a fixed clock
// (NOVA_LEDGER_NOW) in a fixed time zone (TZ, +02:00, no daylight saving), so nothing here touches the live ledger or its lock. Subjects are fake. Nothing reaches a network,
// Telegram or Claude Code.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync, existsSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const CLI = join(ROOT, 'ops', 'ledger', 'ledger.mjs');
const FIXTURE = join(HERE, 'fixtures', 'ledger', 'ledger.json');
const NOW = '2026-10-23 14:00';
// Local times are read in this zone, in this process and in every CLI it spawns.
const TZ = 'Etc/GMT-2';
process.env.TZ = TZ;

const lib = await import(pathToFileURL(CLI).href);
const lock = await import(pathToFileURL(join(HERE, 'lock.mjs')).href);

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), 'nova-ledger-test-'));
  const store = join(dir, 'ledger.json');
  const run = (args, env = {}) => {
    const r = spawnSync(process.execPath, [CLI, ...args], {
      encoding: 'utf8', env: { ...process.env, TZ, NOVA_LEDGER_FILE: store, NOVA_LEDGER_NOW: NOW, ...env },
    });
    let out = null;
    try { out = JSON.parse(r.stdout.trim()); } catch { /* shown by the assertion */ }
    return { status: r.status, out, raw: r.stdout + r.stderr };
  };
  return { dir, store, run, done() { rmSync(dir, { recursive: true, force: true }); } };
}

const ADD = ['add', '--what', 'Example Project (DRILL): tell the owner about the fixture', '--source', 'telegram:9001',
  '--look-again', '2026-10-23 16:30', '--closes-on', 'the fixture reply is read and summarised'];
const add = (s, extra = []) => s.run([...ADD, ...extra]);
const readStore = (s) => JSON.parse(readFileSync(s.store, 'utf8'));

test('add writes an open entry with an opaque id, opened now (+02:00) and a look-again', () => {
  const s = scratch();
  try {
    const r = add(s);
    assert.equal(r.status, 0, r.raw);
    assert.equal(r.out.ok, true);
    assert.equal(r.out.entry.id, 'p-20261023-1');
    assert.equal(r.out.entry.status, 'open');
    assert.equal(r.out.entry.opened, '2026-10-23T14:00:00+02:00');
    assert.equal(r.out.entry.look_again, '2026-10-23T16:30:00+02:00');
    assert.equal(r.out.entry.closed_at, null);
    assert.equal(add(s).out.entry.id, 'p-20261023-2', 'the second id of the day counts on');
    const doc = readStore(s);
    assert.equal(doc.v, 1);
    assert.equal(doc.entries.length, 2);
    assert.equal(s.run(['check']).out.ok, true);
  } finally { s.done(); }
});

test('add takes an explicit id, a due time and a note, and accepts ISO times with an offset', () => {
  const s = scratch();
  try {
    const r = s.run([...ADD.slice(0, 6), '2026-10-23T09:00:00Z', '--closes-on', 'x reply', '--id', 'p-custom-1', '--due', '2026-10-30 17:00', '--note', 'fixture note']);
    assert.equal(r.status, 0, r.raw);
    assert.equal(r.out.entry.id, 'p-custom-1');
    assert.equal(r.out.entry.look_again, '2026-10-23T09:00:00Z');
    assert.equal(r.out.entry.due, '2026-10-30T17:00:00+02:00');
    assert.equal(r.out.entry.note, 'fixture note');
    const dup = add(s, ['--id', 'p-custom-1']);
    assert.equal(dup.status, 1);
    assert.deepEqual([dup.out.code, dup.out.field, dup.out.reason], ['invalid-entry', 'id', 'duplicate']);
    const bad = add(s, ['--id', 'Bad Id']);
    assert.deepEqual([bad.out.field, bad.out.reason], ['id', 'invalid']);
  } finally { s.done(); }
});

test('look-again moves the time and may replace the note; close and drop need evidence and end the entry', () => {
  const s = scratch();
  try {
    add(s); add(s); add(s);
    const la = s.run(['look-again', 'p-20261023-1', '2026-11-02 09:00', '--note', 'after the holiday']);
    assert.equal(la.out.entry.look_again, '2026-11-02T09:00:00+02:00');
    assert.equal(la.out.entry.note, 'after the holiday');

    const noEv = s.run(['close', 'p-20261023-1']);
    assert.deepEqual([noEv.status, noEv.out.field, noEv.out.reason], [1, 'evidence', 'missing']);
    assert.equal(readStore(s).entries[0].status, 'open', 'a refused close changes nothing');

    const c = s.run(['close', 'p-20261023-1', '--evidence', 'reply read, owner told on Telegram 9002']);
    assert.equal(c.status, 0, c.raw);
    assert.equal(c.out.entry.status, 'closed');
    assert.equal(c.out.entry.closed_at, '2026-10-23T14:00:00+02:00');
    assert.equal(c.out.entry.evidence, 'reply read, owner told on Telegram 9002');

    const d = s.run(['drop', 'p-20261023-2', '--evidence', 'they said: leave it']);
    assert.equal(d.out.entry.status, 'dropped');
    assert.equal(d.out.entry.evidence, 'they said: leave it');

    for (const args of [['close', 'p-20261023-1', '--evidence', 'again'], ['look-again', 'p-20261023-2', '2026-12-01 09:00'], ['drop', 'p-20261023-1', '--evidence', 'x']]) {
      const r = s.run(args);
      assert.deepEqual([r.status, r.out.code], [1, 'not-open'], `${args[0]} on a finished entry is refused`);
    }
    assert.equal(s.run(['close', 'p-nope-1', '--evidence', 'x']).out.code, 'not-found');
    assert.equal(s.run(['check']).out.open, 1);
  } finally { s.done(); }
});

test('list orders open entries soonest look-again first; --due lists only the due, most overdue first; --all adds the finished', () => {
  const s = scratch();
  try {
    const at = (t, id) => s.run(['add', '--what', `Example ${id} (DRILL)`, '--source', 'telegram:9001', '--look-again', t, '--closes-on', 'x reply', '--id', id]);
    at('2026-10-25 09:00', 'p-late-1');
    at('2026-10-22 09:00', 'p-over-2');
    at('2026-10-23 14:00', 'p-now-3');
    at('2026-10-20 09:00', 'p-over-1');
    s.run(['close', 'p-now-3', '--evidence', 'done']);
    at('2026-10-23 14:00', 'p-now-4');
    const all = s.run(['list']);
    assert.deepEqual(all.out.entries.map((e) => e.id), ['p-over-1', 'p-over-2', 'p-now-4', 'p-late-1']);
    const due = s.run(['list', '--due']);
    assert.deepEqual(due.out.entries.map((e) => e.id), ['p-over-1', 'p-over-2', 'p-now-4'], 'at or before now, most overdue first');
    assert.equal(due.out.count, 3);
    const every = s.run(['list', '--all']);
    assert.deepEqual(every.out.entries.map((e) => e.id), ['p-over-1', 'p-over-2', 'p-now-4', 'p-late-1', 'p-now-3']);
  } finally { s.done(); }
});

test('list on a missing store is an empty list; the fixture store is a clean ledger', () => {
  const s = scratch();
  try {
    assert.deepEqual([s.run(['list']).status, s.run(['list']).out.count], [0, 0]);
    assert.deepEqual(s.run(['check']).out, { ok: true, exists: false, code: null, entries: 0, open: 0, problems: [] });
    copyFileSync(FIXTURE, s.store);
    const c = s.run(['check']);
    assert.deepEqual([c.status, c.out.ok, c.out.entries, c.out.open], [0, true, 3, 2]);
    assert.deepEqual(s.run(['list', '--due']).out.entries.map((e) => e.id), ['p-20261020-1']);
  } finally { s.done(); }
});

test('contract refusals: missing or bad fields, bad times, usage, and a store that breaks the contract', () => {
  const s = scratch();
  try {
    const expect = (r, field, reason) => assert.deepEqual([r.status, r.out.code, r.out.field, r.out.reason], [1, 'invalid-entry', field, reason], r.raw);
    expect(s.run(['add', '--source', 'telegram:9001', '--look-again', NOW, '--closes-on', 'x reply']), 'what', 'missing');
    expect(s.run(['add', '--what', 'x thing', '--look-again', NOW, '--closes-on', 'x reply']), 'source', 'missing');
    expect(s.run(['add', '--what', 'x thing', '--source', 'telegram:9001', '--look-again', NOW]), 'closes_on', 'missing');
    expect(s.run(['add', '--what', 'x thing', '--source', 'telegram:9001', '--closes-on', 'x reply']), 'look_again', 'missing');
    expect(s.run(['add', '--what', 'x thing', '--source', 'telegram:9001', '--look-again', 'next week', '--closes-on', 'x reply']), 'look_again', 'invalid');
    expect(s.run(['add', '--what', 'x thing', '--source', 'telegram:9001', '--look-again', '2026-13-45 99:99', '--closes-on', 'x reply']), 'look_again', 'invalid');
    expect(add(s, ['--due', 'soon']), 'due', 'invalid');
    assert.equal(existsSync(s.store), false, 'a refused add writes no store');
    for (const args of [[], ['frobnicate'], ['add', '--what'], ['close'], ['list', '--nope'], ['look-again', 'p-x-1']]) {
      const r = s.run(args);
      assert.deepEqual([r.status, r.out.code], [2, 'usage'], `usage for ${JSON.stringify(args)}`);
    }
    writeFileSync(s.store, '{"v":1,"entries":[{"id":"p-bad-1"}]}');
    const chk = s.run(['check']);
    assert.deepEqual([chk.status, chk.out.ok, chk.out.problems[0].id, chk.out.problems[0].field], [1, false, 'p-bad-1', 'what']);
    const w = add(s);
    assert.deepEqual([w.status, w.out.code], [1, 'store-invalid'], 'a store that breaks the contract is not written to');
    assert.equal(readFileSync(s.store, 'utf8'), '{"v":1,"entries":[{"id":"p-bad-1"}]}');
    writeFileSync(s.store, 'not json');
    assert.equal(add(s).out.code, 'store-unreadable');
    assert.equal(readFileSync(s.store, 'utf8'), 'not json', 'an unreadable store is left as it was');
    writeFileSync(s.store, '{"v":2,"entries":[]}');
    assert.equal(s.run(['check']).out.code, 'bad-version');
  } finally { s.done(); }
});

test('field guards: single line, 600 characters, no long digit runs, no currency, no secret shapes', () => {
  const p = lib.textProblem;
  assert.equal(p('one line of words'), null);
  assert.equal(p(''), 'missing');
  assert.equal(p(null), 'missing');
  assert.equal(p(null, false), null);
  assert.equal(p(42), 'invalid');
  assert.equal(p('two\nlines'), 'multiline');
  assert.equal(p('two\rlines'), 'multiline');
  assert.equal(p('x'.repeat(600)), null);
  assert.equal(p('x'.repeat(601)), 'too-long');
  assert.equal(p('account 123456789012'), 'digits');
  assert.equal(p('card 4111 1111 1111 1111'), 'digits', 'spaces do not hide a long run');
  assert.equal(p('card 4111-1111-1111-1111'), 'digits', 'hyphens do not hide a long run');
  assert.equal(p('number 12345678901'), null, '11 digits pass');
  for (const t of ['pay EUR 500', 'pay EUR500', 'send GBP 12', 'about USD 40', 'SGD 9', 'INR 1000', 'costs $5', 'costs € 7', 'costs £3', 'costs ¥300']) {
    assert.equal(p(t), 'currency', t);
  }
  for (const t of ['the key sk-abcdef123456', 'token ghp_abcdef123456', 'bot xoxb-123-abc', 'header Bearer abc123', '-----BEGIN PRIVATE KEY-----']) {
    assert.equal(p(t), 'secret', t);
  }
  // What must pass: Telegram ids, commit shas, hex ids, ticket keys, dates, task-force wording, other upper-case words.
  for (const t of ['Telegram 8817', 'Telegram 1234567', 'merged 7eebab7', 'task e60fe06fa71ee83b', 'task e23a5fc0c11b0b5a opened', 'GHP-442 and ES-575',
    'look again 2026-10-23 16:30', 'the task-force asked', 'a risk-free option', '2 rm files', 'costs 5 euros', 'the API 3 docs']) {
    assert.equal(p(t), null, t);
  }
});

test('every guarded field is refused on the CLI by name and code, and the refusal never quotes the text', () => {
  const s = scratch();
  try {
    const secret = 'sk-LEAKYLEAKYLEAKY';
    const cases = [
      [['--what', `pay USD 40 ${secret}`], 'what', 'currency'],
      [['--what', 'line one\nline two'], 'what', 'multiline'],
      [['--source', 'card 4111111111111111'], 'source', 'digits'],
      [['--closes-on', `proof ${secret}`], 'closes_on', 'secret'],
      [['--note', 'x'.repeat(601)], 'note', 'too-long'],
      [['--note', 'spent EUR 12'], 'note', 'currency'],
    ];
    for (const [over, field, reason] of cases) {
      const args = [...ADD];
      for (let i = 0; i < over.length; i += 2) {
        const at = args.indexOf(over[i]);
        if (at === -1) args.push(over[i], over[i + 1]); else args[at + 1] = over[i + 1];
      }
      const r = s.run(args);
      assert.deepEqual([r.status, r.out.field, r.out.reason], [1, field, reason], r.raw);
      assert.ok(!r.raw.includes('LEAKY') && !r.raw.includes('4111') && !r.raw.includes('x'.repeat(40)), 'no offending text in the answer');
    }
    add(s);
    const ev = s.run(['close', 'p-20261023-1', '--evidence', 'paid GBP 30']);
    assert.deepEqual([ev.out.field, ev.out.reason], ['evidence', 'currency']);
    assert.deepEqual(readStore(s).entries.map((e) => e.status), ['open']);
    assert.equal(s.run(['look-again', 'p-20261023-1', '2026-11-01 09:00', '--note', 'two\nlines']).out.reason, 'multiline');
  } finally { s.done(); }
});

test('a write leaves no temp file behind, and a failed write leaves the store as it was', () => {
  const s = scratch();
  try {
    add(s); add(s);
    s.run(['look-again', 'p-20261023-1', '2026-11-01 09:00']);
    s.run(['close', 'p-20261023-2', '--evidence', 'done']);
    const before = readFileSync(s.store, 'utf8');
    add(s, ['--what', 'bad EUR 5']);
    assert.equal(readFileSync(s.store, 'utf8'), before);
    const left = readdirSync(s.dir).filter((f) => f.endsWith('.tmp'));
    assert.deepEqual(left, [], 'no ledger.json.<pid>.tmp remains');
    assert.deepEqual(readdirSync(s.dir).sort(), ['ledger.json', 'ledger.json.locks.log']);
  } finally { s.done(); }
});

test('a held ledger lock makes a write exit 10 with busy and write nothing; a read still works', () => {
  const s = scratch();
  try {
    add(s);
    const before = readFileSync(s.store, 'utf8');
    const held = lock.acquire({ path: `${s.store}.lock`, owner: 'ledger-test-holder', logPath: join(s.dir, 'holder.log') });
    assert.equal(held.ok, true);
    try {
      const r = add(s);
      assert.deepEqual([r.status, r.out.code], [10, 'busy']);
      assert.equal(readFileSync(s.store, 'utf8'), before, 'a busy write changes nothing');
      assert.equal(s.run(['list']).out.count, 1, 'a read does not take the lock');
    } finally { lock.release({ path: `${s.store}.lock`, owner: held.owner, logPath: join(s.dir, 'holder.log') }); }
    assert.equal(add(s).status, 0, 'free again, the write goes through');
    assert.equal(existsSync(`${s.store}.lock`), false, 'the CLI gives its lock back');
  } finally { s.done(); }
});

test('the ledger lock is taken by symbol for the live store (a getter into the main checkout state/)', () => {
  assert.match(lock.LOCKS.ledger.split(String.fromCharCode(92)).join('/'), /\/state\/\.ledger\.lock$/);
  const src = readFileSync(CLI, 'utf8');
  assert.match(src, /lock: 'ledger'/);
});

test('the store and its lock are gitignored (default paths)', () => {
  for (const p of ['state/ledger/ledger.json', 'state/.ledger.lock']) {
    const r = spawnSync('git', ['-C', ROOT, 'check-ignore', '-q', p]);
    assert.equal(r.status, 0, `${p} must be ignored by git`);
  }
  const tracked = spawnSync('git', ['-C', ROOT, 'ls-files', 'state/ledger'], { encoding: 'utf8' });
  assert.equal(tracked.stdout.trim(), '', 'nothing of the store is tracked');
});

test('the CLI names no one-shot file and stays on Node built-ins', () => {
  const src = readFileSync(CLI, 'utf8');
  assert.ok(!/oneshots/i.test(src), 'no wake: the ledger writes no one-shot');
  assert.ok(!/ops\/clock|promises\.md/i.test(src));
  const imports = [...src.matchAll(/^import .* from '([^']+)'/gm)].map((m) => m[1]);
  for (const i of imports) assert.ok(i.startsWith('node:') || i === '../../state/hooks/lock.mjs', `import ${i}`);
});

test('digit guard: Telegram id lists, dates and ranges pass; card, account and long-id shapes still refuse', () => {
  const p = lib.textProblem;
  for (const t of ['Telegram 8817', 'Telegram 8817 and 8824', 'Telegram 9583', 'Telegram 9442, 9443', 'Telegram 10012 10013', 'tg:9581', 'tg:9581; tg:9583', 'Telegram 9581. Telegram 9583. Telegram 9590',
    '2026-10-26-2026-10-27', '2026-10-26 - 2026-10-27', '2026-10-26–2026-10-27', 'from 2026-10-26 to 2026-10-27 via Telegram 8817 8824']) {
    assert.equal(p(t), null, t);
  }
  for (const t of ['thread 1761470000000', '3782 822463 10005', '1234-567-89012', '5140-1234-5678', '8817 8824 8859', '4111 1111 1111 1111',
    'Telegram 4111 1111 1111 1111', 'Telegram 12345678901234', 'Telegram 8817 8824 8859', 'Telegram 8817, 8824 and 8859', 'Telegram 1234567 7654321', 'bare 123456789012', '12342026-10-26 5678 9012', '5140-1234-5678-2026-10-26',
    'card 4111-1111-1111-1111 on 2026-10-26']) {
    assert.equal(p(t), 'digits', t);
  }
});

test('parseTime rejects impossible dates and clocks, on the input side only', () => {
  for (const t of ['2026-02-30 10:00', '2026-04-31 10:00', '2026-10-26 24:00', '2026-10-26 10:60', '2026-02-29T10:00:00+02:00']) {
    assert.equal(lib.parseTime(t), null, t);
  }
  assert.equal(lib.parseTime('2028-02-29 10:00'), '2028-02-29T10:00:00+02:00');
  assert.equal(lib.parseTime('2026-10-26T23:59:59+02:00'), '2026-10-26T23:59:59+02:00');
  assert.notEqual(lib.instant('2026-02-30T10:00:00+02:00'), null, 'instant() stays lenient so a stored value is never blocked');
  const s = scratch();
  try {
    const r = s.run(['add', '--what', 'x thing', '--source', 'telegram:9001', '--look-again', '2026-02-30 10:00', '--closes-on', 'x reply']);
    assert.deepEqual([r.status, r.out.field, r.out.reason], [1, 'look_again', 'invalid']);
  } finally { s.done(); }
});

test('list --due and the order use the earlier of look-again and due', () => {
  const s = scratch();
  try {
    const at = (id, look, due) => s.run(['add', '--what', `Example ${id} (DRILL)`, '--source', 'telegram:9001', '--look-again', look, '--closes-on', 'x reply', '--id', id, ...(due ? ['--due', due] : [])]);
    at('p-plain-1', '2026-10-25 09:00');
    at('p-due-early', '2026-10-30 09:00', '2026-10-22 09:00');
    at('p-due-late', '2026-10-21 09:00', '2026-10-30 09:00');
    const due = s.run(['list', '--due']);
    assert.deepEqual(due.out.entries.map((e) => e.id), ['p-due-late', 'p-due-early'], 'an earlier due counts; a later due does not hide the look-again');
    assert.deepEqual(s.run(['list']).out.entries.map((e) => e.id), ['p-due-late', 'p-due-early', 'p-plain-1']);
  } finally { s.done(); }
});

test('a flag followed by another flag is a usage error, not a value', () => {
  const s = scratch();
  try {
    const r = s.run(['add', '--what', '--source', 'telegram:9001', '--look-again', NOW, '--closes-on', 'x reply']);
    assert.deepEqual([r.status, r.out.code], [2, 'usage']);
    assert.equal(existsSync(s.store), false);
    assert.equal(s.run(['close', 'p-x-1', '--evidence', '--note']).status, 2);
  } finally { s.done(); }
});

test('digit guard: the Telegram carve-out is capped at 11 digits per stretch; a date glued by a hyphen to other digits is not masked', () => {
  const p = lib.textProblem;
  for (const t of ['2026-10-26-2026-10-30', '2026-10-26-2026-10-30 and Telegram 8817 8824']) {
    assert.equal(p(t), null, t);
  }
  for (const t of ['2026-10-15-1234-5678', '1234-5678-2026-10-15', '2026-10-26-2026-10-30-1234-5678', 'Telegram 1234 5678 9012 3456 7890',
    'Telegram 8817 8824 8859 8860 8861 8862 8863', 'Telegram 1234 5678 9012 3456', 'Telegram 4111 1111 1111-1111',
    'Telegram 4111111 Telegram 111111111', 'Telegram 41111 Telegram 11111 Telegram 111111', 'Telegram 123456 2026-10-15-123456']) {
    assert.equal(p(t), 'digits', t);
  }
});

test('parseTime rejects an impossible UTC offset, on the input side only', () => {
  for (const t of ['2026-10-26T10:00:00+25:00', '2026-10-26T10:00:00-15:00', '2026-10-26T10:00:00+08:60', '2026-10-26T10:00:00+14:30']) {
    assert.equal(lib.parseTime(t), null, t);
  }
  for (const t of ['2026-10-26T10:00:00+14:00', '2026-10-26T10:00:00-12:00', '2026-10-26T10:00:00+05:45', '2026-10-26T10:00:00Z']) {
    assert.equal(lib.parseTime(t), t, t);
  }
  assert.notEqual(lib.instant('2026-10-26T10:00:00+14:30'), null, 'instant() stays lenient');
});

test('a release that finds the lock lost does not fail the run; the answer carries lock_release: lost', () => {
  const s = scratch();
  const prev = process.env.NOVA_LEDGER_FILE;
  process.env.NOVA_LEDGER_FILE = s.store;
  try {
    const out = lib.withStore(() => ({ result: { ok: true } }), { release: (o) => { lock.release(o); return { ok: false, status: 'lost', exitCode: 20 }; } });
    assert.deepEqual(out, { ok: true, lock_release: 'lost' });
    const clean = lib.withStore(() => ({ result: { ok: true } }));
    assert.deepEqual(clean, { ok: true }, 'a normal release adds nothing');
  } finally {
    if (prev === undefined) delete process.env.NOVA_LEDGER_FILE; else process.env.NOVA_LEDGER_FILE = prev;
    s.done();
  }
});


test('list --today adds what is wanted later today (local), not tomorrow', () => {
  const s = scratch();
  try {
    const at = (id, look) => s.run(['add', '--what', `Example ${id} (DRILL)`, '--source', 'telegram:9001', '--look-again', look, '--closes-on', 'x reply', '--id', id]);
    at('p-over-1', '2026-10-22 09:00');
    at('p-later-1', '2026-10-23 18:00');
    at('p-last-1', '2026-10-23 23:59');
    at('p-tomorrow-1', '2026-10-24 00:00');
    assert.deepEqual(s.run(['list', '--due']).out.entries.map((e) => e.id), ['p-over-1']);
    const today = s.run(['list', '--today']);
    assert.equal(today.status, 0, today.raw);
    assert.deepEqual(today.out.entries.map((e) => e.id), ['p-over-1', 'p-later-1', 'p-last-1'], 'up to local midnight, soonest first');
  } finally { s.done(); }
});

test('a local "YYYY-MM-DD HH:MM" time is stored with the local offset of that date', () => {
  assert.equal(lib.parseTime('2026-10-23 16:30'), '2026-10-23T16:30:00+02:00');
  assert.equal(lib.parseTime('2026-10-23T16:30'), '2026-10-23T16:30:00+02:00');
  assert.equal(lib.parseTime('2026-10-23 16:30:15'), '2026-10-23T16:30:15+02:00');
  assert.equal(lib.instant(lib.parseTime('2026-10-23 16:30')), Date.parse('2026-10-23T14:30:00Z'));
});

test('the contract in the CLI header names the store, the commands and what to do on lock_release: lost', () => {
  const head = readFileSync(CLI, 'utf8').split('\nimport ')[0];
  for (const needle of ['state/ledger/ledger.json', 'look-again', 'evidence', '--due', '--today', "the machine's local"]) {
    assert.ok(head.includes(needle), `header names ${needle}`);
  }
  assert.match(head, /lock_release: lost[\s\S]{0,200}⚠️/);
  assert.match(head, /11 digits or fewer/);
});
