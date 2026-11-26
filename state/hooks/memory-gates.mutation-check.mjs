#!/usr/bin/env node
// memory-gates.mutation-check.mjs — the missed-save detector's validation and the core budget gate
// must be caught by their process suites (formats §8, §12.2).
//
// The detector's `record` is what stands between a model's verdicts and Nova's list, so a check it
// stops making lets a model put words in the owner's mouth or count a day twice. The core budget keeps what Nova sees on every
// turn short. Each mutant is a REAL textual edit to a REAL copy of one module in a throwaway
// mkdtemp skeleton (the modules the suites run, everything they import, the suites, their helpers
// and fixtures). The named suite must fail on the named case:
//   detect.mjs
//   - the quote check dropped          -> a quote that is not the owner's words in that round is accepted;
//   - the slug check dropped           -> a verdict naming no active note is accepted;
//   - the needs-slug check dropped     -> a saved, late or repeat verdict with no note is accepted;
//   - the already-recorded check dropped -> a day is recorded twice;
//   - the open-finding check dropped   -> a repeat of a finding that was never open is accepted;
//   - the repeat destination dropped   -> a repeat naming no note, file or finding is accepted;
//   memory-core.mjs
//   - the budget gate dropped          -> a save that overflows core is written;
//   - the rulings sheet budget dropped -> the sheet grows past 200 lines and 12,000 tokens;
//   inject.mjs, the rulings sheet's resident check (a ruling skipped as resident never reaches Nova
//   by push, so each half of the check must hold):
//   - the loaded-line match dropped    -> a ruling changed since the load is skipped as resident;
//   - the load-time bound dropped      -> a session that started before RULINGS.md existed is read
//                                         as having loaded today's sheet;
//   - the fail-safe dropped            -> with no loaded copy to read, every sheet ruling is skipped;
//   - the dirty-file gate dropped      -> a sheet ahead of HEAD is read as the committed blob;
//   - the skip leaks onto the peer push, the Door or a file read -> a loaded ruling is held back
//     where it must always come.
// The real modules must pass the same suites.
//
// Run: node state/hooks/memory-gates.mutation-check.mjs   (or via state/hooks/test-all.mjs)

import { mkdtempSync, rmSync, readFileSync, writeFileSync, cpSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runNode, failingCases, pool, mutantConcurrency, exitWith, importClosure } from './mutation-lib.mjs';

const IS_ENTRYPOINT =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

const HERE = dirname(fileURLToPath(import.meta.url)); // …/state/hooks
const DETECT_SUITE = 'detect.test.mjs';
const CORE_SUITE = 'memory-core.test.mjs';
const INJECT_SUITE = 'inject.test.mjs';
const DOOR_SUITE = 'inject-door.test.mjs';
const READ_SUITE = 'inject-read.test.mjs';
const SUITES = [DETECT_SUITE, CORE_SUITE, INJECT_SUITE, DOOR_SUITE, READ_SUITE];
const SUITE_HELPERS = ['memory-test-world.mjs'];
const ENTRY_MODULES = ['detect.mjs', 'capture.mjs', 'apply.mjs', 'inject.mjs', 'inject-door.mjs']; // the suites run all five
const FIXTURE_DIRS = ['detector', 'golden'].map((d) => join('fixtures', 'memory', d));

const MUTANTS = [
  {
    name: 'the quote check dropped',
    file: 'detect.mjs',
    target: "if (tokens(quote).length === 0 || !normalised(round.owner).includes(normalised(quote))) return { reason: 'quote-not-found' };",
    mutant: "/* MUTANT: any quote is the owner's */",
    defectCase: 'record drops every verdict the bundle does not bear out, logging only the reason',
  },
  {
    name: 'the slug check dropped',
    file: 'detect.mjs',
    target: "if (slug !== null && (typeof slug !== 'string' || !ctx.slugs.has(slug))) return { reason: 'unknown-slug' };",
    mutant: '/* MUTANT: any slug names a note */',
    defectCase: 'record drops every verdict the bundle does not bear out, logging only the reason',
  },
  {
    name: 'the needs-slug check dropped',
    file: 'detect.mjs',
    target: "if (NEEDS_SLUG.has(v) && !slug) return { reason: 'needs-slug' };",
    mutant: '/* MUTANT: a saved verdict needs no note */',
    defectCase: 'record drops every verdict the bundle does not bear out, logging only the reason',
  },
  {
    name: 'the already-recorded check dropped',
    file: 'detect.mjs',
    target: 'if (readLedger(cfg.stateDir).some((r) => r.date === dateStr)) throw new Refusal(3, `${dateStr} is already recorded`);',
    mutant: '/* MUTANT: a day may be recorded twice */',
    defectCase: 'record refuses a missing bundle, a malformed or mismatched verdicts file, and a second run for the same day',
  },
  {
    name: 'the open-finding check dropped',
    file: 'detect.mjs',
    target: "if (!ctx.openFindings.has(repeatOf)) return { reason: 'unknown-finding' };",
    mutant: '/* MUTANT: any id is an open finding */',
    defectCase: 'record checks a repeat names a note, a file or an open finding',
  },
  {
    name: 'the repeat destination dropped',
    file: 'detect.mjs',
    target: "if (v === 'repeat' && !slug && !repeatOf && (!routed || routed === 'memory')) return { reason: 'needs-slug' };",
    mutant: '/* MUTANT: a repeat names nothing */',
    defectCase: 'record checks a repeat names a note, a file or an open finding',
  },
  {
    name: 'the rulings sheet budget dropped',
    file: 'memory-core.mjs',
    suite: CORE_SUITE,
    target: 'if (!sheetFits({ lines: kept.length + 1, tokens: Math.ceil((chars + add) / 4) })) break;',
    mutant: '/* MUTANT: the sheet is never full */',
    defectCase: 'over its budget the sheet leaves out the oldest rulings, which push then carries, and no save is refused',
  },
  {
    name: 'the loaded-line match dropped',
    file: 'inject.mjs',
    suite: INJECT_SUITE,
    target: '&& loaded !== null && loaded.has(lineKey(note.sheetLine));',
    mutant: '&& loaded !== null; // MUTANT: any listed ruling was loaded',
    defectCase: 'a ruling changed since the load is pushed until a load holds its new line',
  },
  {
    name: 'the load-time bound dropped',
    file: 'inject.mjs',
    suite: INJECT_SUITE,
    target: "const sha = storeGit(['log', '-1', '--format=%H', `--before=@${before}`, '--', RULINGS_FILE]);",
    mutant: "const sha = storeGit(['log', '-1', '--format=%H', '--', RULINGS_FILE]); // MUTANT: the latest sheet was loaded",
    defectCase: 'a session loaded before the sheet existed gets the push until a load after its first commit',
  },
  {
    name: 'the dirty-file gate dropped',
    file: 'inject.mjs',
    suite: INJECT_SUITE,
    target: "if (storeGit(['diff', '--quiet', 'HEAD', '--', RULINGS_FILE]) === undefined) return null;",
    mutant: '/* MUTANT: a dirty sheet reads as committed */',
    defectCase: 'with RULINGS.md dirty against its last commit nothing is resident',
  },
  {
    name: 'the fail-safe dropped',
    file: 'inject.mjs',
    suite: INJECT_SUITE,
    target: '&& loaded !== null && loaded.has(lineKey(note.sheetLine));',
    mutant: '&& (loaded === null || loaded.has(lineKey(note.sheetLine))); // MUTANT: unknown means loaded',
    defectCase: 'with git unreadable nothing is resident',
  },
  {
    name: 'the skip leaks onto the peer push',
    file: 'inject.mjs',
    suite: INJECT_SUITE,
    target: 'transcriptPath: input.transcript_path, maxEntries: PEER_MAX_ENTRIES,',
    mutant: 'transcriptPath: input.transcript_path, maxEntries: PEER_MAX_ENTRIES, skipResident: true, // MUTANT',
    defectCase: "a peer's message brings at most 2 notes, rulings on the sheet included, ranked on the envelope's text alone",
  },
  {
    name: 'the skip leaks onto the Door',
    file: 'inject-door.mjs',
    suite: DOOR_SUITE,
    target: 'const ranked = rankNotes(notes, query);',
    mutant: "const ranked = rankNotes(notes.filter((n) => typeof n.sheetLine !== 'string'), query); // MUTANT",
    defectCase: 'a ruling the session has loaded on the sheet still surfaces at the Door',
  },
  {
    name: 'the skip leaks onto a file read',
    file: 'inject-read.mjs',
    suite: READ_SUITE,
    target: 'select: (notes) => notesForRead(notes, target),',
    mutant: 'select: (notes) => notesForRead(notes, target), skipResident: true, // MUTANT',
    defectCase: 'a ruling the session has loaded on the sheet still arrives with the file it amends',
  },
  {
    name: 'the core budget gate dropped',
    file: 'memory-core.mjs',
    suite: CORE_SUITE,
    target: 'if (fits(m)) return null;',
    mutant: 'return null; // MUTANT: core is never full',
    defectCase: 'a save that would take core past its budget is refused, naming the budget, and nothing is written',
  },
];

function moduleClosure() {
  return importClosure(HERE, [...ENTRY_MODULES, ...SUITE_HELPERS, ...SUITES]);
}

function copySkeleton(root, modules) {
  for (const f of modules) cpSync(join(HERE, f), join(root, f));
  for (const dir of FIXTURE_DIRS) {
    mkdirSync(join(root, dir), { recursive: true });
    cpSync(join(HERE, dir), join(root, dir), { recursive: true });
  }
}

function runSuite(dir, suite) {
  return runNode(['--test', '--test-reporter=tap', join(dir, suite)]);
}

async function checkOneMutant(m, modules) {
  const original = readFileSync(join(HERE, m.file), 'utf8');
  const occurrences = original.split(m.target).length - 1;
  if (occurrences !== 1) {
    return { problem: `[${m.name}] target must appear exactly once in ${m.file} (found ${occurrences}). target: ${m.target}` };
  }
  const root = mkdtempSync(join(tmpdir(), 'nova-gates-mutant-'));
  try {
    copySkeleton(root, modules);
    const target = join(root, m.file);
    const mutated = original.replace(m.target, m.mutant);
    if (mutated === original) return { problem: `[${m.name}] the substitution did not change the bytes` };
    writeFileSync(target, mutated, 'utf8');
    if (readFileSync(target, 'utf8') === original) return { problem: `[${m.name}] the mutant on disk is byte-identical to the original` };

    const bad = await runSuite(root, m.suite || DETECT_SUITE);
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
  const [results, ...good] = await Promise.all([
    pool(MUTANTS, mutantConcurrency(), (m) => checkOneMutant(m, modules)),
    ...SUITES.map((suite) => runSuite(HERE, suite)),
  ]);
  for (const r of results) {
    if (r.problem) problems.push(r.problem);
    else console.log(r.line);
  }
  good.forEach((g, i) => {
    if (g.status === 0) return;
    problems.push(`the REAL ${SUITES[i]} failed against the unmutated modules`);
    console.error((g.stdout || '') + (g.stderr || ''));
  });
  if (problems.length) {
    for (const p of problems) console.error(`mutation-check: FAIL — ${p}`);
    return 1;
  }
  console.log(`mutation-check: PASS — all ${MUTANTS.length} mutants caught by name; the real modules pass their own suites.`);
  return 0;
}

if (IS_ENTRYPOINT) exitWith('mutation-check', main);

export { main };
