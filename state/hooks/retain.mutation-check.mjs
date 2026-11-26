#!/usr/bin/env node
// retain.mutation-check.mjs — episode retention's prune decision must be caught by its process
// suite (formats §12.4).
//
// Retention deletes the owner's words for good, so a defect either keeps them past their purpose or
// deletes a day the detector hasn't read, or one an anchor may still cite. Each mutant is a REAL
// textual edit to a REAL copy of retain.mjs in a throwaway mkdtemp skeleton (retain.mjs and
// apply.mjs, which the suite runs, everything they import, and the suite with its helpers).
// The suite must fail on the named case:
//   - the ledger-row requirement dropped -> an unprocessed old day is deleted;
//   - the 30-day floor dropped           -> a day under 30 days old is deleted;
//   - the cut-off a day too young        -> a day 29 days old is deleted;
//   - the live-store guard dropped       -> a forged clock deletes in the live store;
//   - the state folder allowed live      -> a state folder from env goes unrefused in the live store;
//   - the dismiss hash check dropped     -> a queue that moved since --list loses another line,
//                                           perhaps an authority refusal;
//   - the security digest dropped        -> a security line is dismissed with no word to the owner;
//   - the digest refusal dropped         -> a dismissal goes ahead when its digest line failed;
//   - a security line resolves by slug   -> a save under the refused slug clears the evidence;
//   - the stale digest dropped           -> the roll takes a stale security line off unreported;
//   - the influence cap not security     -> a save that tried to override a standing note of the owner's is
//                                           dismissed with no word to the owner.
// The real modules must pass the same suite.
//
// Run: node state/hooks/retain.mutation-check.mjs   (or via state/hooks/test-all.mjs)

import { mkdtempSync, rmSync, readFileSync, writeFileSync, cpSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runNode, failingCases, pool, mutantConcurrency, exitWith, importClosure } from './mutation-lib.mjs';

const IS_ENTRYPOINT =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

const HERE = dirname(fileURLToPath(import.meta.url)); // …/state/hooks
const SUITE = 'retain.test.mjs';
const SUITE_HELPERS = ['memory-test-world.mjs'];
const ENTRY_MODULES = ['retain.mjs', 'apply.mjs']; // the suite runs both

const MUTANTS = [
  {
    name: 'the ledger-row requirement dropped',
    file: 'retain.mjs',
    target: 'if (!row) { kept.unprocessed.push(date); continue; }',
    mutant: 'if (!row) { deleted.push(date); continue; } // MUTANT: no proof of processing needed',
    defectCase: 'an old day the detector has processed is deleted; an unprocessed old day is kept and reported',
  },
  {
    name: 'the 30-day floor dropped',
    file: 'retain.mjs',
    target: 'if (!(date < cutoff)) continue;',
    mutant: '/* MUTANT: every day is old */',
    defectCase: 'no day under 30 days old is deleted, whatever the ledger says',
  },
  {
    name: 'the cut-off a day too young',
    file: 'retain.mjs',
    target: 'return localDateStr(new Date(now.getTime() - KEEP_DAYS * DAY_MS));',
    mutant: 'return localDateStr(new Date(now.getTime() - (KEEP_DAYS - 1) * DAY_MS)); // MUTANT: 29 days',
    defectCase: 'no day under 30 days old is deleted, whatever the ledger says',
  },
  {
    name: 'the live-store guard dropped',
    file: 'retain.mjs',
    target: 'if (refused) {',
    mutant: 'if (false) { // MUTANT: overrides reach the live store',
    defectCase: 'against the live store, a forged clock is refused before anything is deleted',
  },
  {
    name: 'the state folder allowed live',
    file: 'memory-env.mjs',
    target: "'NOVA_NO_COMMIT', 'NOVA_STATE_DIR',",
    mutant: "'NOVA_NO_COMMIT', // MUTANT: NOVA_STATE_DIR may steer the live store",
    defectCase: 'against the live store, a state-folder override is refused and no live file is touched',
  },
  {
    name: 'the dismiss hash check dropped',
    file: 'retain.mjs',
    target: 'if (reviewHash(lines[i]) !== String(hash)) {',
    mutant: 'if (false) { // MUTANT: any line under that number goes',
    defectCase: 'review --dismiss refuses when the numbered line is not the one listed: the queue moved since --list',
  },
  {
    name: 'the security digest dropped',
    file: 'retain.mjs',
    target: 'if (security && !appendDigest(cfg.stateDir, `Memory | Nova dismissed a security review line: ${lines[i]}`, now)) {',
    mutant: 'if (false) { // MUTANT: a security dismissal goes unreported',
    defectCase: 'a security review dismissal writes one digest line with the dismissed line in full',
  },
  {
    name: 'the digest refusal dropped',
    file: 'retain.mjs',
    target: "throw new Refusal(3, `review line ${n} is a security line and the digest could not be written, so it stays in the queue`);",
    mutant: '/* MUTANT: the append runs, its failure is ignored */',
    defectCase: 'a security review dismissal refuses (exit 3) and keeps the line when the digest cannot be written',
  },
  {
    name: 'a security line resolves by slug',
    file: 'retain.mjs',
    target: "if (isSecurityReviewLine(line)) return date < staleBefore ? 'stale' : null;",
    mutant: '/* MUTANT: a security line closes like any other */',
    defectCase: 'a security review line never resolves by its slug: a note saved, updated, retired or gone under it leaves it open',
  },
  {
    name: 'the stale digest dropped',
    file: 'retain.mjs',
    target: 'if (!appendDigest(cfg.stateDir, `Memory | a security review line left the queue (stale after 30 days): ${line}`, now)) {',
    mutant: 'if (false) { // MUTANT: a stale security line goes unreported',
    defectCase: 'a stale security review line leaves the queue with one digest line holding it in full',
  },
  {
    name: 'the influence cap not security',
    file: 'memory-io.mjs',
    target: 'const SECURITY_REFUSALS = [AUTHORITY_REFUSAL, SCRUB_REFUSAL, INFLUENCE_REFUSAL];',
    mutant: 'const SECURITY_REFUSALS = [AUTHORITY_REFUSAL, SCRUB_REFUSAL]; // MUTANT: the influence cap left out',
    defectCase: 'an influence-cap review line counts as security when it is dismissed',
  },
];

// The entry modules plus every module they import by relative path, so the mutant copy runs
// exactly the code the live one does.
function moduleClosure() {
  return importClosure(HERE, [...ENTRY_MODULES, ...SUITE_HELPERS, SUITE]);
}

function copySkeleton(root, modules) {
  for (const f of new Set([...modules, SUITE])) cpSync(join(HERE, f), join(root, f));
}

function runSuite(dir) {
  return runNode(['--test', '--test-reporter=tap', join(dir, SUITE)]);
}

async function checkOneMutant(m, modules) {
  const original = readFileSync(join(HERE, m.file), 'utf8');
  const occurrences = original.split(m.target).length - 1;
  if (occurrences !== 1) {
    return { problem: `[${m.name}] target must appear exactly once in ${m.file} (found ${occurrences}). target: ${m.target}` };
  }
  const root = mkdtempSync(join(tmpdir(), 'nova-retain-mutant-'));
  try {
    copySkeleton(root, modules);
    const target = join(root, m.file);
    const mutated = original.replace(m.target, m.mutant);
    if (mutated === original) return { problem: `[${m.name}] the substitution did not change the bytes` };
    writeFileSync(target, mutated, 'utf8');
    if (readFileSync(target, 'utf8') === original) return { problem: `[${m.name}] the mutant on disk is byte-identical to the original` };

    const bad = await runSuite(root);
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
    runSuite(HERE),
  ]);
  for (const r of results) {
    if (r.problem) problems.push(r.problem);
    else console.log(r.line);
  }
  if (good.status !== 0) {
    problems.push(`the REAL ${SUITE} failed against the unmutated modules`);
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
