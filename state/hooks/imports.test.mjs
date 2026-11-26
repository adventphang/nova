// imports.test.mjs: every relative import in every shipped module resolves to a file that exists.
// Run: node --test state/hooks/imports.test.mjs   (or: node state/hooks/test-all.mjs)
//
// A module that imports a file nobody ships fails only when that code path runs, which for a
// nightly job can be days later. This reads the source instead: static `import … from`,
// `export … from`, side-effect `import '…'` and dynamic `import('…')` with a literal specifier.
// Fixture folders and node_modules are skipped; they hold deliberately broken or foreign code.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { join, dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '..', '..');
// This file's own examples are strings, not imports.
const SELF = fileURLToPath(import.meta.url);
const SKIP_DIRS = new Set(['node_modules', '.git', 'fixtures']);

// A commented-out import is not an import: comments are blanked before matching.
const stripComments = (src) => src
  .replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, ' '))
  .replace(/(^|[^:\\'"`])\/\/[^\n]*/g, '$1');

const SPECIFIERS = [
  /\bimport\s+(?:[\w*{}\s,$]+?\s+from\s+)?['"]([^'"]+)['"]/g,   // import x from '…' / import '…'
  /\bexport\s+(?:\*|\{[^}]*\})\s*(?:as\s+\w+\s*)?from\s+['"]([^'"]+)['"]/g, // export … from '…'
  /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,                     // import('…')
];

export function relativeImports(src) {
  const code = stripComments(src);
  const out = new Set();
  for (const re of SPECIFIERS) {
    for (const m of code.matchAll(re)) if (m[1].startsWith('./') || m[1].startsWith('../')) out.add(m[1]);
  }
  return [...out];
}

function shippedModules(dir = REPO, acc = []) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) shippedModules(join(dir, e.name), acc);
    } else if (/\.(mjs|js)$/.test(e.name) && join(dir, e.name) !== SELF) {
      acc.push(join(dir, e.name));
    }
  }
  return acc;
}

test('the import scanner sees every form and ignores comments and bare specifiers', () => {
  const src = [
    "import { a } from './a.mjs';",
    "import b, { c } from '../b.mjs';",
    "import './side.mjs';",
    "export { d } from './d.mjs';",
    "export * from './e.mjs';",
    "const f = await import('./f.mjs');",
    "import { readFileSync } from 'node:fs';",
    "// import { x } from './commented.mjs';",
    "/* import y from './block.mjs'; */",
  ].join('\n');
  assert.deepEqual(relativeImports(src).sort(), ['../b.mjs', './a.mjs', './d.mjs', './e.mjs', './f.mjs', './side.mjs']);
});

test('every relative import in every shipped module resolves to an existing file', () => {
  const modules = shippedModules();
  assert.ok(modules.length > 0, 'found no modules to check');
  const missing = [];
  for (const file of modules) {
    let src;
    try { src = readFileSync(file, 'utf8'); } catch { continue; }
    for (const spec of relativeImports(src)) {
      const target = resolve(dirname(file), spec.split('?')[0]);
      if (!existsSync(target) || !statSync(target).isFile()) {
        missing.push(`${relative(REPO, file).replace(/\\/g, '/')} imports ${spec}`);
      }
    }
  }
  assert.deepEqual(missing, [], `unresolved imports:\n${missing.join('\n')}`);
});
