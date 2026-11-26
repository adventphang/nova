// cases.mjs — how the stay-up suites (launcher, host, heartbeat, restart, schedule) run their cases.
//
// Almost every case runs the code under test as its own processes, in its own throwaway world, on a fake clock: the
// time is what the case passes in (NOVA_HOST_NOW), never how long anything took. Such a case shares nothing with
// another but this process, so the suite runs several at once. Their cost is the processes they start, not waiting,
// and on Windows starting processes side by side goes several times faster than one after another.
//
// A case that measures time on the real clock (the spacing of the long-running host's pings, how many go out in a few
// seconds) is a realTimeTest instead. It runs alone, before the group, so no other case's processes slow the host it
// times or this process's timers. A case that runs the long-running host but counts its ticks, never seconds, needs
// no such care and stays in the group.
//
// Usage, in a suite:
//   const { test, realTimeTest, runCases } = cases();
//   test('...', async () => { ... });          // a case on a fake clock, queued for the group
//   realTimeTest('...', async () => { ... });  // a case on the real clock, run on its own
//   runCases('cases on a fake clock');          // last line of the suite: the group, CONCURRENCY at a time
//
// Each queued case keeps its own name, options and body; only when it runs changes.

import { test as nodeTest, describe } from 'node:test';

// How many fake-clock cases run at once. Measured on a 16-thread desktop: four takes each suite well
// under a minute; eight, beside five other suites, starved this process, so the fakes it serves (a Bot API, a ping
// endpoint, an inbox) answered too late. A suite whose cases mostly wait inside the code under test may ask for more.
export const CONCURRENCY = 4;

export function cases({ concurrency = CONCURRENCY } = {}) {
  const queued = [];
  let ran = false;
  return {
    test: (...args) => {
      if (ran) throw new Error('a case queued after runCases() would never run');
      queued.push(args);
    },
    realTimeTest: nodeTest,
    runCases(name) {
      ran = true;
      describe(name, { concurrency }, () => { for (const args of queued) nodeTest(...args); });
    },
  };
}
