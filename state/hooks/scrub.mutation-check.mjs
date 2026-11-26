#!/usr/bin/env node
// scrub.mutation-check.mjs — the scrub's gates must be caught by its process suite.
//
// Each mutant is a REAL textual edit to a REAL copy of scrub.mjs in a throwaway mkdtemp
// skeleton (scrub.mjs, apply.mjs and everything apply.mjs imports, the precision suite and
// its fixture). The precision suite then runs `apply.mjs --remember` against the mutant, and
// must fail on the named case:
//   - credentials redacted instead of refused       -> a seeded credential is saved;
//   - the identifier-plus-health pair rule disabled -> seeded PHI is saved in clear;
//   - a reference to the owner not an identifier    -> the owner's health is saved in clear;
//   - entropy scored outside keyword context        -> a lookalike is refused.
// The real modules must pass the same suite.
//
// Run: node state/hooks/scrub.mutation-check.mjs   (or via state/hooks/test-all.mjs)

import { mkdtempSync, rmSync, readFileSync, writeFileSync, cpSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runNode, failingCases, pool, mutantConcurrency, exitWith, importClosure } from './mutation-lib.mjs';

const IS_ENTRYPOINT =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

const HERE = dirname(fileURLToPath(import.meta.url)); // …/state/hooks
const SUITE = 'scrub.precision.test.mjs';
const FIXTURES_REL = join('fixtures', 'memory', 'scrub');
const ENTRY_MODULES = ['apply.mjs', 'scrub.mjs'];

const MUTANTS = [
  {
    name: 'credentials redacted, not refused',
    target: "const refuse = hits.some((h) => h.action === 'refuse');",
    mutant: 'const refuse = false; // MUTANT: nothing ever refuses',
    defectCase: 'a seeded credential is refused: GitHub token (api-key)',
  },
  {
    name: 'identifier-plus-health pair rule disabled',
    target: 'if (HEALTH_RE.test(sentence) && identifiers.some((re) => re.test(sentence))) {',
    mutant: 'if (false /* MUTANT: pair rule off */ && HEALTH_RE.test(sentence)) {',
    defectCase: 'seeded identifier-plus-health text is redacted and the note saved: titled name with a diagnosis',
  },
  {
    name: 'a reference to the owner no longer an identifier',
    target: 'const identifiers = [...IDENTIFIER_RES, ...OWNER_RES,',
    mutant: 'const identifiers = [...IDENTIFIER_RES, /* MUTANT: the owner dropped */',
    defectCase: 'seeded identifier-plus-health text is redacted and the note saved: the owner with a condition',
  },
  {
    name: 'entropy scored outside keyword context',
    target: 'if (i - lastKeyword > KEYWORD_WINDOW) continue;',
    mutant: '/* MUTANT: every opaque token is scored */',
    defectCase: 'a lookalike saves: coast-trip-itinerary-doc',
  },
];

// apply.mjs and scrub.mjs plus every module they import by relative path, so the mutant
// copy runs exactly the code the live one does.
function moduleClosure() {
  return importClosure(HERE, [...ENTRY_MODULES, SUITE]);
}

function copySkeleton(root, modules) {
  for (const f of [...modules, SUITE]) cpSync(join(HERE, f), join(root, f));
  mkdirSync(join(root, FIXTURES_REL), { recursive: true });
  cpSync(join(HERE, FIXTURES_REL), join(root, FIXTURES_REL), { recursive: true });
}

function runSuite(dir) {
  return runNode(['--test', '--test-reporter=tap', join(dir, SUITE)]);
}

async function checkOneMutant(m, modules) {
  const original = readFileSync(join(HERE, 'scrub.mjs'), 'utf8');
  const occurrences = original.split(m.target).length - 1;
  if (occurrences !== 1) {
    return { problem: `[${m.name}] target must appear exactly once in scrub.mjs (found ${occurrences}). target: ${m.target}` };
  }
  const root = mkdtempSync(join(tmpdir(), 'nova-scrub-mutant-'));
  try {
    copySkeleton(root, modules);
    const target = join(root, 'scrub.mjs');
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
