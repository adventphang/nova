#!/usr/bin/env node
// memory-health.mutation-check.mjs — a failed nightly run must reach the owner as AMBER or RED, and the
// health suite must be shown to catch it (formats §12.6, §12.8).
//
// Only AMBER and RED reach the owner, so a defect that turns a failed night GREEN hides the failure
// from them entirely. Each mutant is a REAL textual edit to a REAL copy of memory-health.mjs in a
// throwaway mkdtemp skeleton (health, everything it imports, the suite, its helpers, its fixtures
// and the command file it reads), laid out as state/hooks/ under a fake repo root. The suite must
// fail on the named case:
//   - the failed-step reason dropped     -> a failed or skipped step leaves the line GREEN;
//   - an unrecorded step counted as ok   -> a step the night never reached passes for done;
//   - the RED threshold one night late   -> a step failing two nights running is only AMBER;
//   - the stale-run check dropped        -> a night with no run at all passes for GREEN;
//   - the gap check dropped              -> nights missed before tonight's run go unseen;
//   - the judged night ignored           -> a night with no rows reads as the last clean one.
// The real modules must pass the same suite.
//
// Run: node state/hooks/memory-health.mutation-check.mjs   (or via state/hooks/test-all.mjs)

import { mkdtempSync, rmSync, readFileSync, writeFileSync, cpSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runNode, failingCases, pool, mutantConcurrency, exitWith, importClosure } from './mutation-lib.mjs';

const IS_ENTRYPOINT =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

const HERE = dirname(fileURLToPath(import.meta.url)); // …/state/hooks
const REPO = join(HERE, '..', '..');
const SUITE = 'memory-health.test.mjs';
const SUITE_HELPERS = ['memory-test-world.mjs'];
const ENTRY_MODULES = ['memory-health.mjs'];
const FIXTURE_DIR = join('fixtures', 'memory', 'health');
// The suite reads the /memory-health command too, by its path from the repo root.
const COMMAND = join('.claude', 'commands', 'memory-health.md');

const STEPS_CASE = 'a step that failed or was skipped last night makes it AMBER, naming the step';
const MISSED_CASE = 'a missed night makes it AMBER, and three missed nights make it RED';

const MUTANTS = [
  {
    name: 'the failed-step reason dropped',
    target: "for (const st of n.steps.filter((x) => x.outcome !== 'ok')) {",
    mutant: 'for (const st of n.steps.filter(() => false)) { // MUTANT: no step ever fails',
    defectCase: STEPS_CASE,
  },
  {
    name: 'an unrecorded step counted as ok',
    target: "const outcome = r ? r.outcome : 'skipped';",
    mutant: "const outcome = r ? r.outcome : 'ok'; // MUTANT: a missing row passes",
    defectCase: STEPS_CASE,
  },
  {
    name: 'the RED threshold one night late',
    target: "if (st.outcome === 'failed' && st.runs >= RED_FAILED_RUNS)",
    mutant: "if (st.outcome === 'failed' && st.runs > RED_FAILED_RUNS) /* MUTANT: three nights */",
    defectCase: 'the same step failing on two nights running makes it RED',
  },
  {
    name: 'the stale-run check dropped',
    target: 'const stale = hours > STALE_RUN_HOURS ? Math.round(hours / 24) - 1 : 0;',
    mutant: 'const stale = 0; // MUTANT: an old run is fine',
    defectCase: MISSED_CASE,
  },
  {
    name: 'the gap check dropped',
    target: 'const gap = dates[1] ? Math.round((Date.parse(dates[0]) - Date.parse(dates[1])) / DAY_MS) - 1 : 0;',
    mutant: 'const gap = 0; // MUTANT: nights before tonight are never missed',
    defectCase: MISSED_CASE,
  },
  {
    name: 'the judged night ignored',
    target: 'const notRecorded = judged !== null && !byDate.has(judged);',
    mutant: 'const notRecorded = false; // MUTANT: the latest night with rows stands in',
    defectCase: 'with --digest, a night with no rows of its own is AMBER, not the last good night',
  },
].map((m) => ({ file: 'memory-health.mjs', ...m }));

function moduleClosure() {
  return importClosure(HERE, [...ENTRY_MODULES, ...SUITE_HELPERS, SUITE]);
}

// The skeleton's repo root holds state/hooks/ and the command file, as the real repo does.
function copySkeleton(root, modules) {
  const hooks = join(root, 'state', 'hooks');
  mkdirSync(join(hooks, FIXTURE_DIR), { recursive: true });
  for (const f of new Set([...modules, SUITE])) cpSync(join(HERE, f), join(hooks, f));
  cpSync(join(HERE, FIXTURE_DIR), join(hooks, FIXTURE_DIR), { recursive: true });
  mkdirSync(dirname(join(root, COMMAND)), { recursive: true });
  cpSync(join(REPO, COMMAND), join(root, COMMAND));
  return hooks;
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
  const root = mkdtempSync(join(tmpdir(), 'nova-health-mutant-'));
  try {
    const hooks = copySkeleton(root, modules);
    const target = join(hooks, m.file);
    const mutated = original.replace(m.target, m.mutant);
    if (mutated === original) return { problem: `[${m.name}] the substitution did not change the bytes` };
    writeFileSync(target, mutated, 'utf8');
    if (readFileSync(target, 'utf8') === original) return { problem: `[${m.name}] the mutant on disk is byte-identical to the original` };

    const bad = await runSuite(hooks);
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
