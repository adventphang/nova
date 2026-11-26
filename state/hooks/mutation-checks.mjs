// mutation-checks.mjs: the one place that says what each mutation check guards.
//
// test-all.mjs runs a mutation check only when one of its `guards` differs from the
// merge-base with main (or under --full). So a check's entry must list everything whose
// change could alter its verdict: every module it mutates, every suite it runs, and what
// those suites read (fixtures, sibling modules, test clients). A file missing from `guards`
// is a mutation check that silently stops running when that file changes.
//
// Not listed, because test-all.mjs always counts them: the check script itself, this
// manifest, mutation-lib.mjs, and test-all.mjs.
//
// Paths are repo-relative with forward slashes. A trailing "/" guards a whole directory.
// mutation-checks.test.mjs fails if a check script has no entry, a guard does not exist,
// or a script names a .mjs file that no guard covers.
//
// The memory checks' module guards are derived from the import graph (`closure`), from the entry
// points each check's suites run and the suites themselves, so a module one of them starts to
// import is guarded at once. Only their fixture folders are listed by hand.

import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importClosure } from './mutation-lib.mjs';

const HOOKS = dirname(fileURLToPath(import.meta.url));
const closure = (...entries) => importClosure(HOOKS, entries).map((f) => `state/hooks/${f}`);

export const MUTATION_CHECKS = [
  {
    script: 'lock.mutation-check.mjs',
    guards: [
      'state/hooks/lock.mjs',
      'state/hooks/lock.test.mjs',
    ],
  },
  {
    script: 'scrub.mutation-check.mjs',
    guards: [
      // the suite saves through apply.mjs; the check copies its imports too
      ...closure('scrub.mjs', 'apply.mjs', 'scrub.precision.test.mjs'),
      'state/hooks/fixtures/memory/scrub/',
    ],
  },
  {
    script: 'memory-containment.mutation-check.mjs',
    guards: [
      // the suites save through apply.mjs, and run capture.mjs, retain.mjs and memory-health.mjs
      // against the live-store guard
      ...closure('apply.mjs', 'capture.mjs', 'retain.mjs', 'memory-health.mjs', 'memory-anchor.test.mjs', 'memory-authority.test.mjs', 'memory-turns.test.mjs', 'memory-test-world.mjs'),
      'state/hooks/fixtures/memory/turns/',
      'state/hooks/fixtures/memory/authority/',
    ],
  },
  {
    script: 'garden.mutation-check.mjs',
    guards: [
      // the suites run garden.mjs, which applies its ops through apply.mjs
      ...closure('garden.mjs', 'apply.mjs', 'garden.test.mjs', 'garden-merges.test.mjs', 'memory-test-world.mjs'),
      'state/hooks/fixtures/memory/garden/',
    ],
  },
  {
    script: 'retain.mutation-check.mjs',
    guards: [
      // the suite runs retain.mjs and detect.mjs, and saves through apply.mjs
      ...closure('retain.mjs', 'detect.mjs', 'apply.mjs', 'retain.test.mjs', 'memory-test-world.mjs'),
    ],
  },
  {
    script: 'memory-health.mutation-check.mjs',
    guards: [
      // the suite runs memory-health.mjs, which reads the status log through memory-status.mjs
      ...closure('memory-health.mjs', 'memory-health.test.mjs', 'memory-test-world.mjs'),
      'state/hooks/fixtures/memory/health/',
      '.claude/commands/memory-health.md',
    ],
  },
  {
    script: 'memory-gates.mutation-check.mjs',
    guards: [
      // the suites run detect.mjs and capture.mjs, save through apply.mjs and push through
      // inject.mjs (its prompt, peer and read entries) and inject-door.mjs (the Door)
      ...closure('detect.mjs', 'capture.mjs', 'apply.mjs', 'inject.mjs', 'inject-door.mjs', 'detect.test.mjs', 'memory-core.test.mjs',
        'inject.test.mjs', 'inject-door.test.mjs', 'inject-read.test.mjs', 'memory-test-world.mjs'),
      'state/hooks/fixtures/memory/detector/',
      'state/hooks/fixtures/memory/golden/',
    ],
  },
];

// Files whose change means every check could behave differently.
export const ALWAYS_GUARDED = [
  'state/hooks/test-all.mjs',
  'state/hooks/mutation-checks.mjs',
  'state/hooks/mutation-lib.mjs',
];

// Pure: which checks run, and why. `changed` is a Set of repo-relative paths, or null when
// git could not say (then everything runs: fail safe).
export function selectChecks({ checks = MUTATION_CHECKS, changed, full = false, always = ALWAYS_GUARDED, against = 'the merge-base with main' }) {
  return checks.map((c) => {
    if (full) return { ...c, run: true, why: '--full' };
    if (changed === null) return { ...c, run: true, why: 'git could not list changes, so running everything' };
    const own = `state/hooks/${c.script}`;
    const hits = [...changed].filter((f) =>
      f === own || always.includes(f) || c.guards.some((g) => (g.endsWith('/') ? f.startsWith(g) : f === g)));
    return hits.length
      ? { ...c, run: true, why: `changed: ${hits.slice(0, 3).join(', ')}${hits.length > 3 ? `, +${hits.length - 3} more` : ''}` }
      : { ...c, run: false, why: `no guarded file differs from ${against}` };
  });
}
