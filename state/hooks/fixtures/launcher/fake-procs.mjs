#!/usr/bin/env node
// fake-procs.mjs: a stand-in for the process table in launcher.test.mjs, for the launcher's stale
// Telegram poller step. The launcher runs it as `node fake-procs.mjs <command>` when NOVA_LAUNCHER_PROCS names it.
// It never looks at, starts or ends a real process.
//
// The table lives in one JSON file (FAKE_PROCS_STATE), rewritten by every call:
//   table    [{ pid, ppid, name, start, cmd }] — start is a Windows FILETIME (UTC) as text, as Win32_Process gives it
//   survive    true: a kill leaves the process in the table, as a process that will not end
//   killFails  true: a kill exits 1 and leaves the process in the table, as a kill the system refuses
//   failChain  true: a chain call exits 3, as a table that cannot be read
//   slowChainMs  each chain call takes this long to answer, as a slow WMI does
//   calls      every call, in order, for the suite to read
// With FAKE_CALL_ORDER set, each call also appends `procs <command>` to that file, which the multiplexer stand-in shares,
// so the suite can see the order of process-table and multiplexer calls.
// Commands, answering as platform.processChain does (rows carry startMs, epoch milliseconds, from the FILETIME):
//   chain <pid> <marker>   JSON list: the process and then its parents, up to eight, stopping at the first pid not in
//                          the table; each row { pid, ppid, name, start, marker }, marker true only on the first row
//                          and only when its command line holds <marker>. Command lines never leave this file.
//   kill <pid>             takes the process out of the table (unless survive); exit 1 when it is not there, or with
//                          killFails

import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';

const file = process.env.FAKE_PROCS_STATE;
const world = JSON.parse(readFileSync(file, 'utf8'));
world.calls = world.calls || [];
world.table = world.table || [];
const args = process.argv.slice(2);
world.calls.push(args);
if (process.env.FAKE_CALL_ORDER) appendFileSync(process.env.FAKE_CALL_ORDER, `procs ${args[0]}\n`);

let status = 0;
let out = '';
const byPid = (pid) => world.table.find((p) => Number(p.pid) === Number(pid));

if (args[0] === 'chain' && world.slowChainMs) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, world.slowChainMs);

if (args[0] === 'chain' && world.failChain) {
  status = 3;
} else if (args[0] === 'chain') {
  const rows = [];
  let cur = byPid(args[1]);
  for (let i = 0; i < 8 && cur; i++) {
    const startMs = /^\d+$/.test(String(cur.start || '')) ? Number(BigInt(cur.start) / 10000n) - 11644473600000 : NaN;
    rows.push({ pid: cur.pid, ppid: cur.ppid, name: cur.name, start: cur.start, startMs, marker: i === 0 && String(cur.cmd || '').includes(args[2]) });
    cur = cur.ppid > 0 ? byPid(cur.ppid) : undefined;
  }
  out = JSON.stringify(rows);
} else if (args[0] === 'kill') {
  if (!byPid(args[1]) || world.killFails) status = 1;
  else if (!world.survive) world.table = world.table.filter((p) => Number(p.pid) !== Number(args[1]));
} else {
  status = 2;
}

writeFileSync(file, JSON.stringify(world, null, 1));
if (out) process.stdout.write(`${out}\n`);
process.exit(status);
