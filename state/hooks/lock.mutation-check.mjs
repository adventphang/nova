#!/usr/bin/env node
// lock.mutation-check.mjs — the suite-must-catch-the-bug demand, mechanised.
//
// "The suite must be shown to catch the age-only bug — revert the predicate to age-only and
//  confirm the suite fails; restore and confirm it passes. A suite that passes against
//  both versions proves nothing."
//
// Mechanised so it is REPEATABLE IN REVIEW rather than a claim in a commit message.
// The mutation is a REAL textual edit to a REAL copy of lock.mjs in a throwaway
// mkdtemp directory. It is emphatically NOT an env-gated `age-only` branch inside
// production lock.mjs — that would be a fixture standing in for the effect, and
// production code would have been built to accommodate its own mutant. (The real-mtime rule, one level
// up: the assertion that the mutation actually applied is why "the edit silently missed"
// cannot pass as a green.)
//
// Run: node state/hooks/lock.mutation-check.mjs   (or via state/hooks/test-all.mjs)
// Exit 0 only if: the mutation changed the bytes, the mutant suite FAILS with the
// live-heartbeat-long case among the failures, and the real module PASSES.

import { mkdtempSync, rmSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runNode, failingCases, exitWith } from './mutation-lib.mjs';

const IS_ENTRYPOINT =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

const HERE = dirname(fileURLToPath(import.meta.url));
const MODULE = join(HERE, 'lock.mjs');
const SUITE = join(HERE, 'lock.test.mjs');

// The live-heartbeat-long case — the age-only defect as a single assertion. A suite that
// fails for an incidental reason proves nothing, so we require THIS case by name.
const DEFECT_CASE = 'live heartbeat, long-held';

// Expected: the mutant fails more than the heartbeat cases. Case "the test-all symbol resolves
// to a .test-all.lock under a state/ dir" also fails in the mutant copy, and that is harmless:
// the copy runs from a throwaway tmpdir that is not inside a git checkout, so mainStateDir()
// falls back to dirname(HOOKS_DIR) = the tmpdir itself and the path has no /state/ segment. It
// says nothing about the heartbeat predicate. (The ledger case behaves the same way: its symbol resolves to a lock under
// the main checkout's state/, so in the throwaway copy that case fails for the same harmless reason.) The check therefore asserts on the named defect
// case only, never on the failure count.

// The predicate's liveness branch, verbatim. Substituting it leaves rule 3's
// acquired_at-at-30-minutes rule to decide every lock — i.e. exactly the age-only
// predicate procedures/lock.md names as the defect.
const TARGET = 'if (hbMs !== null && hbCount > 0) {';
const MUTANT = 'if (false /* MUTANT: age-only predicate */ && hbMs !== null && hbCount > 0) {';

function runSuite(file) {
  return runNode(['--test', '--test-reporter=tap', file], { env: { ...process.env } });
}

async function main() {
  const problems = [];
  const original = readFileSync(MODULE, 'utf8');
  const suiteSrc = readFileSync(SUITE, 'utf8');

  // The suite and this check must agree on the case name, or the "among the failures"
  // assertion silently degrades into "something failed".
  if (!suiteSrc.includes(DEFECT_CASE)) {
    console.error(`mutation-check: FAIL — lock.test.mjs no longer contains the case name "${DEFECT_CASE}"`);
    return 1;
  }

  const occurrences = original.split(TARGET).length - 1;
  if (occurrences !== 1) {
    console.error(`mutation-check: FAIL — the predicate target must appear exactly once in lock.mjs (found ${occurrences}).`);
    console.error(`  target: ${TARGET}`);
    return 1;
  }

  const dir = mkdtempSync(join(tmpdir(), 'nova-lock-mutant-'));
  try {
    const mutantModule = join(dir, 'lock.mjs');
    const mutantSuite = join(dir, 'lock.test.mjs');
    const mutated = original.replace(TARGET, MUTANT);

    // A mutation that silently failed to apply is a FALSE GREEN.
    if (mutated === original) {
      console.error('mutation-check: FAIL — the substitution did not change the bytes.');
      return 1;
    }
    writeFileSync(mutantModule, mutated);
    copyFileSync(SUITE, mutantSuite);
    if (readFileSync(mutantModule, 'utf8') === original) {
      console.error('mutation-check: FAIL — the mutant on disk is byte-identical to the original.');
      return 1;
    }

    // The mutant suite and the real suite are independent (own copy, own mkdtemp cases): run together.
    const [bad, good] = await Promise.all([runSuite(mutantSuite), runSuite(SUITE)]);

    // (1) The mutant must FAIL, and the live-heartbeat-long case must be among the failures.
    const badOut = (bad.stdout || '') + (bad.stderr || '');
    const badFails = failingCases(badOut);
    if (bad.status === 0) {
      problems.push('the age-only mutant PASSED the suite — the suite does not catch the age-only bug');
    }
    if (!badFails.some((l) => l.includes(DEFECT_CASE))) {
      problems.push(`the mutant failed, but not on "${DEFECT_CASE}" — an incidental failure proves nothing`);
    }

    // (2) The real module must PASS.
    if (good.status !== 0) {
      problems.push('the REAL lock.mjs failed its own suite');
      console.error((good.stdout || '') + (good.stderr || ''));
    }

    if (problems.length) {
      for (const p of problems) console.error(`mutation-check: FAIL — ${p}`);
      console.error(`  mutant failures: ${badFails.length ? badFails.map((l) => l.trim()).join(' | ') : '(none)'}`);
      return 1;
    }

    console.log(`mutation-check: PASS — age-only mutant fails ${badFails.length} case(s) incl. "${DEFECT_CASE}"; the real module passes.`);
    return 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (IS_ENTRYPOINT) exitWith('mutation-check', main);

export { main };
