#!/usr/bin/env node
// fake-launcher.mjs — a stand-in for ops/launcher.mjs in host.test.mjs. The host runs it when
// NOVA_HOST_LAUNCHER names it. It starts nothing.
//
// Its script lives in FAKE_LAUNCHER_STATE: { runs: [ { outcome, reason, registered, exit, entry, pane, alert } ],
// calls }. Each call takes the next run (the last one repeats), prints { outcome, reason, registered } as the
// launcher's one JSON line, and exits with `exit` (default 0, or 2 for a stop). Optionally it also:
//   entry   writes a registry entry into NOVA_LAUNCHER_SESSIONS_DIR and its process into NOVA_HOST_PROCS, as a
//           session that came up would
//   pane    puts a `nova` session showing this text into the fake multiplexer world (FAKE_MUX_STATE), as a stopped
//           launch leaves its screen
//   alert   appends a stop line to the state folder's alerts.jsonl, as the launcher does

import { readFileSync, writeFileSync, appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const file = process.env.FAKE_LAUNCHER_STATE;
const world = JSON.parse(readFileSync(file, 'utf8'));
const runs = world.runs || [];
const run = runs[Math.min(world.calls || 0, runs.length - 1)] || { outcome: 'launched' };
world.calls = (world.calls || 0) + 1;
writeFileSync(file, JSON.stringify(world));

if (run.entry) {
  const dir = process.env.NOVA_LAUNCHER_SESSIONS_DIR;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${run.entry.pid}.json`), JSON.stringify(run.entry));
  const procs = JSON.parse(readFileSync(process.env.NOVA_HOST_PROCS, 'utf8'));
  procs.push({ pid: run.entry.pid, ppid: 1, name: 'claude.exe', start: run.entry.procStart, poller: false });
  writeFileSync(process.env.NOVA_HOST_PROCS, JSON.stringify(procs));
}
if (run.pane) {
  const w = JSON.parse(readFileSync(process.env.FAKE_MUX_STATE, 'utf8'));
  w.script = { screens: [{ text: run.pane }] };
  w.sessions = { ...(w.sessions || {}), nova: { screen: 0, buffer: '', lines: [], keys: [], dead: false } };
  writeFileSync(process.env.FAKE_MUX_STATE, JSON.stringify(w));
}
if (run.alert) {
  appendFileSync(join(process.env.NOVA_LAUNCHER_STATE, 'alerts.jsonl'),
    `${JSON.stringify({ t: new Date().toISOString(), source: 'launcher', reason: run.alert, session: 'nova' })}\n`);
}
process.stdout.write(`${JSON.stringify({ outcome: run.outcome, ...(run.reason ? { reason: run.reason } : {}), ...(run.registered !== undefined ? { registered: run.registered } : {}), session: 'nova' })}\n`);
process.exit(run.exit !== undefined ? run.exit : (run.outcome === 'stopped' ? 2 : 0));
