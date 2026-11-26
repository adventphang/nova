#!/usr/bin/env node
// garden.mutation-check.mjs — the gardener's expiry and retire-queue decisions, and the checks
// on its model proposals, must be caught by their process suites (formats §12.3).
//
// The gardener runs unattended every night, and each of these decisions either hides a note from
// Nova (an expiry, a retire) or keeps a stale one in front of her. Each mutant is a REAL textual
// edit to a REAL copy of one module in a throwaway mkdtemp skeleton (garden.mjs, apply.mjs and
// everything they import, the suites, their helpers and fixtures). The mutant's suite then runs
// `garden.mjs` and `apply.mjs --garden` against it, and must fail on the named case:
//   memory-notes.mjs (the applier's check of each op)
//   - EXPIRE no longer waits for valid_until      -> a note still valid is expired;
//   garden.mjs (what the gardener proposes)
//   - expiry on the end date itself               -> a note valid until today is proposed;
//   - a pinned note queued for retirement         -> a pinned note is queued;
//   - the owner's rulings kept out of the queue      -> a ruling its file now holds stays as a duplicate;
//   - any shared term counts as holding the rule  -> a file that differs retires the note;
//   - the polarity check dropped                  -> "never X" is retired by a file saying "X";
//   - a line older than the note decides          -> a note is queued by a line it postdates;
//   - a queued row queued again                   -> the retire queue grows each night.
//   memory-merge.mjs and garden.mjs record-merges (garden-merges.test.mjs)
//   - groups keyed on kind, not subject           -> notes of different subjects are compared;
//   - the applier's same-subject check dropped    -> a hand-written cross-subject MERGE applies;
//   - the shown-together check dropped            -> a note the model never saw is merged;
//   - a pinned note may be retired                -> a proposal unpins a note;
//   - authority rank ignored                      -> Nova's own note supersedes the owner's ruling;
//   - no ruling counts as recent                  -> two recent rulings in doubt are not asked about;
//   - no ambiguity window                         -> saves minutes apart count as ordered;
//   - a standing note may gain new words          -> model text enters the owner's ruling.
// The real modules must pass the same suites.
//
// Run: node state/hooks/garden.mutation-check.mjs   (or via state/hooks/test-all.mjs)

import { mkdtempSync, rmSync, readFileSync, writeFileSync, cpSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runNode, failingCases, pool, mutantConcurrency, exitWith, importClosure } from './mutation-lib.mjs';

const IS_ENTRYPOINT =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

const HERE = dirname(fileURLToPath(import.meta.url)); // …/state/hooks
const SUITES = ['garden.test.mjs', 'garden-merges.test.mjs'];
const SUITE = SUITES[0]; // a mutant's suite unless it names its own
const MERGES = 'garden-merges.test.mjs';
const SUITE_HELPERS = ['memory-test-world.mjs'];
const FIXTURE_DIRS = [join('fixtures', 'memory', 'garden')];
const ENTRY_MODULES = ['garden.mjs', 'apply.mjs']; // the suite runs both

const MUTANTS = [
  {
    name: 'EXPIRE no longer waits for valid_until',
    file: 'memory-notes.mjs',
    target: 'if (!(meta.valid_until < today)) return { refusal: `valid_until ${meta.valid_until} has not passed` };',
    mutant: '/* MUTANT: any dated note expires */',
    defectCase: 'the applier refuses an EXPIRE for a note not yet past its valid_until, and writes nothing',
  },
  {
    name: 'expiry on the end date itself',
    file: 'garden.mjs',
    target: 'if (isIsoDate(n.meta.valid_until) && n.meta.valid_until < today) {',
    mutant: 'if (isIsoDate(n.meta.valid_until) && n.meta.valid_until <= today) { // MUTANT: a day early',
    defectCase: 'a note past its valid_until is marked expired, never deleted, in one memory-garden commit',
  },
  {
    name: 'a pinned note queued for retirement',
    file: 'garden.mjs',
    target: 'if (n.meta.pinned === true) continue;',
    mutant: '/* MUTANT: pinned notes queued too */',
    defectCase: "a governed ruling of the owner's is queued like any note; a pinned note is never queued",
  },
  {
    name: "the owner's rulings kept out of the queue",
    file: 'garden.mjs',
    target: 'if (n.meta.pinned === true) continue;',
    mutant: "if (n.meta.pinned === true || n.meta.provenance === 'owner-stated') continue; // MUTANT: rulings never governed",
    defectCase: "a governed ruling of the owner's is queued like any note; a pinned note is never queued",
  },
  {
    name: 'any shared term counts as holding the rule',
    file: 'garden.mjs',
    target: 'export const GOVERNS_COVERAGE = 0.8;',
    mutant: 'export const GOVERNS_COVERAGE = 0; // MUTANT: any hit governs',
    defectCase: 'a note whose governing file now says something different is flagged for the Night loop, not retired',
  },
  {
    name: 'the polarity check dropped',
    file: 'garden.mjs',
    target: "&& NEGATION_RE.test(m.description || '') === NEGATION_RE.test(said);",
    mutant: '; // MUTANT: "never X" and "X" agree',
    defectCase: 'a note whose governing file now says something different is flagged for the Night loop, not retired',
  },
  {
    name: 'a line older than the note decides',
    file: 'garden.mjs',
    target: 'if (!commitPostdatesNote({ ok: true, date: commit.iso.slice(0, 10), iso: commit.iso }, m.updated)) continue;',
    mutant: '/* MUTANT: any committed line decides */',
    defectCase: 'a file line older than the note, or not committed, decides nothing',
  },
  {
    name: 'a queued row queued again',
    file: 'garden.mjs',
    target: 'if (queued.has(`${n.slug}@${v.governs.commit}`)) continue;',
    mutant: '/* MUTANT: no dedupe */',
    defectCase: 'a note its governing file now holds becomes a retire-queue row, not a direct edit, and only once',
  },
  {
    name: 'groups keyed on kind, not subject',
    file: 'memory-merge.mjs',
    suite: MERGES,
    target: 'const key = n.meta.subject;',
    mutant: 'const key = n.meta.kind; // MUTANT: compares across subjects',
    defectCase: 'notes with different subjects are never grouped; each group holds one subject',
  },
  {
    name: "the applier's same-subject check dropped",
    file: 'memory-merge.mjs',
    suite: MERGES,
    target: 'if (stays.meta.subject !== goes.meta.subject) {',
    mutant: 'if (false) { // MUTANT: any two notes',
    defectCase: 'the applier refuses a hand-written cross-subject MERGE, a SUPERSEDE of a pinned note, and a ruling replaced by a self note',
  },
  {
    name: 'the shown-together check dropped',
    file: 'garden.mjs',
    suite: MERGES,
    target: 'if (!shown.has(a) || shown.get(a) !== shown.get(b)) {',
    mutant: 'if (false) { /* MUTANT: any proposal */',
    defectCase: 'invalid proposals are rejected one by one, and nothing changes',
  },
  {
    name: 'a pinned note may be retired',
    file: 'memory-merge.mjs',
    suite: MERGES,
    target: 'if (goes.meta.pinned === true) return',
    mutant: 'if (false) /* MUTANT: pins ignored */ return',
    defectCase: 'the applier refuses a hand-written cross-subject MERGE, a SUPERSEDE of a pinned note, and a ruling replaced by a self note',
  },
  {
    name: 'authority rank ignored',
    file: 'memory-merge.mjs',
    suite: MERGES,
    target: 'if (rank(stays.meta) < rank(goes.meta)) {',
    mutant: 'if (false) { // MUTANT: any note replaces any other',
    defectCase: 'the applier refuses a hand-written cross-subject MERGE, a SUPERSEDE of a pinned note, and a ruling replaced by a self note',
  },
  {
    name: 'no ruling counts as recent',
    file: 'memory-merge.mjs',
    suite: MERGES,
    target: 'return isIsoDate(day) && daysBetween(day, today) < ASK_DAYS;',
    mutant: 'return false; // MUTANT: never ask',
    defectCase: 'two recent rulings code cannot order change nothing and are queued to Ask the owner',
  },
  {
    name: 'any two save times order a pair',
    file: 'memory-merge.mjs',
    suite: MERGES,
    target: 'export const ORDER_WINDOW_HOURS = 12;',
    mutant: 'export const ORDER_WINDOW_HOURS = 0; // MUTANT: no ambiguity window',
    defectCase: "on the same day the store's save times order two rulings 12 hours or more apart; closer saves are unclear",
  },
  {
    name: 'a standing note may gain new words',
    file: 'memory-merge.mjs',
    suite: MERGES,
    target: 'if (bodyLines(body).some((l) => !allowed.has(normalised(l)))) {',
    mutant: 'if (false) { // MUTANT: model text in a ruling',
    defectCase: 'invalid proposals are rejected one by one, and nothing changes',
  },
];

// garden.mjs and apply.mjs plus every module they import by relative path, so the mutant copy runs
// exactly the code the live one does.
function moduleClosure() {
  return importClosure(HERE, [...ENTRY_MODULES, ...SUITE_HELPERS, ...SUITES]);
}

function copySkeleton(root, modules) {
  for (const f of new Set([...modules, ...SUITES])) cpSync(join(HERE, f), join(root, f));
  for (const dir of FIXTURE_DIRS) {
    mkdirSync(join(root, dir), { recursive: true });
    cpSync(join(HERE, dir), join(root, dir), { recursive: true });
  }
}

function runSuite(dir, suites = [SUITE]) {
  return runNode(['--test', '--test-reporter=tap', ...suites.map((s) => join(dir, s))]);
}

async function checkOneMutant(m, modules) {
  const original = readFileSync(join(HERE, m.file), 'utf8');
  const occurrences = original.split(m.target).length - 1;
  if (occurrences !== 1) {
    return { problem: `[${m.name}] target must appear exactly once in ${m.file} (found ${occurrences}). target: ${m.target}` };
  }
  const root = mkdtempSync(join(tmpdir(), 'nova-garden-mutant-'));
  try {
    copySkeleton(root, modules);
    const target = join(root, m.file);
    const mutated = original.replace(m.target, m.mutant);
    if (mutated === original) return { problem: `[${m.name}] the substitution did not change the bytes` };
    writeFileSync(target, mutated, 'utf8');
    if (readFileSync(target, 'utf8') === original) return { problem: `[${m.name}] the mutant on disk is byte-identical to the original` };

    const bad = await runSuite(root, [m.suite || SUITE]);
    const badFails = failingCases((bad.stdout || '') + (bad.stderr || ''));
    if (bad.status === 0) return { problem: `[${m.name}] the mutant PASSED the suite — the suite does not catch this defect` };
    if (!badFails.some((l) => l.includes(m.defectCase))) {
      return { problem: `[${m.name}] the mutant failed, but not on "${m.defectCase}" — an incidental failure proves nothing (${badFails.length} case(s) failed)` };
    }
    return { line: `  [${m.name}] PASS — mutant fails ${badFails.length} case(s) incl. "${m.defectCase}"` };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function main() {
  const modules = moduleClosure();
  const problems = [];
  const [results, good] = await Promise.all([
    pool(MUTANTS, mutantConcurrency(), (m) => checkOneMutant(m, modules)),
    runSuite(HERE, SUITES),
  ]);
  for (const r of results) {
    if (r.problem) problems.push(r.problem);
    else console.log(r.line);
  }
  if (good.status !== 0) {
    problems.push(`the REAL ${SUITES.join(' and ')} failed against the unmutated modules`);
    console.error((good.stdout || '') + (good.stderr || ''));
  }
  if (problems.length) {
    for (const p of problems) console.error(`mutation-check: FAIL — ${p}`);
    return 1;
  }
  console.log(`mutation-check: PASS — all ${MUTANTS.length} mutants caught by name; the real modules pass their own suite.`);
  return 0;
}

if (IS_ENTRYPOINT) exitWith('mutation-check', main);

export { main };
