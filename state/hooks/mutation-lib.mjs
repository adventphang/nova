// mutation-lib.mjs: the shared plumbing of the *.mutation-check.mjs scripts.
//
// Each check runs its mutants CONCURRENTLY (every mutant lives in its own mkdtemp copy, so
// they share nothing) and runs the real module's suite alongside them. The contract each
// check enforces is unchanged: the real module passes, every mutant fails on its named case.
//
// Concurrency: NOVA_MUTANT_CONCURRENCY (set by test-all.mjs), else max(2, cpus - 2).

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { join } from 'node:path';

// The files `entries` (names in `dir`) import by relative path, followed transitively, entries
// included, sorted: what a check's throwaway copy must hold, and so what its manifest entry
// guards (mutation-checks.mjs). Derived from the code, so a new import can never be left out.
const RELATIVE_IMPORT = /(?:\bfrom\s*|\bimport\s*\(?\s*)['"]\.\/([\w.-]+\.mjs)['"]/g;
export function importClosure(dir, entries) {
  const seen = new Set();
  const todo = [...entries];
  while (todo.length) {
    const f = todo.pop();
    if (seen.has(f)) continue;
    let src;
    try { src = readFileSync(join(dir, f), 'utf8'); } catch { continue; }
    seen.add(f);
    for (const m of src.matchAll(RELATIVE_IMPORT)) todo.push(m[1]);
  }
  return [...seen].sort();
}

export function mutantConcurrency() {
  const n = Number.parseInt(process.env.NOVA_MUTANT_CONCURRENCY ?? '', 10);
  return n >= 1 ? n : Math.max(2, cpus().length - 2);
}

// Run `fn(item, index)` over `items`, at most `limit` at a time. Results keep input order.
export async function pool(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker));
  return results;
}

// Async twin of spawnSync(process.execPath, args, { encoding: 'utf8' }). Never rejects:
// a spawn failure or timeout comes back as `error`, like spawnSync's.
export function runNode(args, { env, cwd, timeoutMs } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let error = null;
    let timedOut = false;
    const child = spawn(process.execPath, args, { env: env ?? process.env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    const timer = timeoutMs
      ? setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs)
      : null;
    child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
    child.on('error', (e) => { error = e; });
    child.on('close', (status) => {
      if (timer) clearTimeout(timer);
      if (timedOut) error = new Error(`timed out after ${timeoutMs}ms`);
      resolve({ status: timedOut ? null : status, stdout, stderr, error });
    });
  });
}

export function failingCases(out) {
  return (out || '').split('\n').filter((l) => /^\s*not ok\s/.test(l));
}

// Entrypoint wrapper shared by every check: run main(), exit with its code.
export function exitWith(label, main) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(`${label}: FAIL — ${(err && err.message) || String(err)}`);
      process.exit(1);
    },
  );
}
