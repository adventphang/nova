// test-temp.mjs — temp folders for tests that remove themselves when the test process exits.
//
// testTemp(prefix) is mkdtempSync under the OS temp folder, plus a record of the folder. On exit, pass or
// fail, every recorded folder is removed, so a suite or test world needs no cleanup of its own. A process
// killed outright (a timeout's SIGKILL) skips the sweep; test-all counts what such a run leaves.
//
// British English in prose and comments; American English in identifiers.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const roots = new Set();

export function sweepTestTemp() {
  for (const d of roots) {
    // A child that still holds a file open on Windows can refuse the removal; the rest still go.
    try { rmSync(d, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); } catch {}
  }
  roots.clear();
}

export function testTemp(prefix = 'nova-test-') {
  const d = mkdtempSync(join(tmpdir(), prefix));
  if (roots.size === 0) process.once('exit', sweepTestTemp);
  roots.add(d);
  return d;
}
