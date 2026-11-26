// launcher-smoke.test.mjs: the launcher's dry run in a real multiplexer pane (psmux on Windows, tmux on Linux). Opt-in:
// it runs only with NOVA_MUX_SMOKE=1, because it may start a multiplexer server, and a server started from inside a
// Claude Code session belongs to that session's process tree. Everywhere else it is skipped.
// Run: NOVA_MUX_SMOKE=1 node --test state/hooks/launcher-smoke.test.mjs
//
// The dry run drives a scratch session `nova-dryrun-smoke` with ops/launcher-stub.mjs in place of Claude Code: the pane
// scrub, the dialog answer and the wake line all go through the multiplexer for real. Then the session is shown to
// outlive the launcher's own process, and an attached client whose terminal is closed, so the terminal is a view and
// not a lifeline. A second launcher run against it does nothing. Then the stand-in is ended: the pane ends with it (the
// launch line ends the shell), and a third run clears what is left and starts afresh. The scratch session is killed at
// the end, and so is the multiplexer server when this test started it and no other session is left on it.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { testTemp } from './test-temp.mjs';
import { OS, muxBin } from '../../ops/platform.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const LAUNCHER = join(HERE, '..', '..', 'ops', 'launcher.mjs');
const SESSION = 'nova-dryrun-smoke';
const enabled = process.env.NOVA_MUX_SMOKE === '1';
const BIN = muxBin({});

function launcher(args, state) {
  const env = { ...process.env, NOVA_LAUNCHER_STATE: state };
  delete env.NOVA_LAUNCHER_MUX;
  const r = spawnSync(process.execPath, [LAUNCHER, '--dry-run', '--session', SESSION, ...args], { encoding: 'utf8', env, timeout: 240000 });
  const last = (r.stdout || '').trim().split('\n').pop();
  return { status: r.status, result: JSON.parse(last), out: r.stdout + r.stderr };
}
const mux = (...a) => spawnSync(BIN, a, { encoding: 'utf8', windowsHide: true });
const pause = (ms) => spawnSync(process.execPath, ['-e', `setTimeout(() => {}, ${ms})`]);
// Polls until check() holds, up to about ten seconds.
function until(check) {
  for (let i = 0; i < 40; i++) { if (check()) return true; pause(250); }
  return false;
}
const serverRunning = () => (OS === 'win32'
  ? /psmux\.exe/i.test(spawnSync('tasklist', ['/FI', 'IMAGENAME eq psmux.exe', '/NH'], { encoding: 'utf8' }).stdout || '')
  : mux('ls').status === 0);
// psmux's list-clients prints `<tty>: <session>: ...`; tmux's list-sessions gives the count of attached clients.
const attached = () => (OS === 'win32'
  ? (mux('list-clients').stdout || '').includes(`${SESSION}:`)
  : (mux('list-sessions', '-F', '#{session_name} #{session_attached}').stdout || '').split(/\r?\n/)
    .some((l) => { const [n, c] = l.trim().split(' '); return n === SESSION && Number(c) > 0; }));
// The pane is gone or dead: without remain-on-exit the session ends with its pane.
const paneEnded = () => mux('has-session', '-t', SESSION).status !== 0
  || (mux('list-panes', '-a', '-F', '#{session_name}|#{pane_dead}').stdout || '').split(/\r?\n/).some((l) => l.trim() === `${SESSION}|1`);

// An attached client in a terminal of its own, which is then closed.
function attachClient() {
  if (OS === 'win32') {
    // psmux attach needs a console of its own, so it starts through Start-Process in a hidden window.
    const pid = Number(spawnSync('powershell', ['-NoProfile', '-Command',
      `(Start-Process psmux -ArgumentList 'attach','-t','${SESSION}' -WindowStyle Hidden -PassThru).Id`], { encoding: 'utf8' }).stdout.trim());
    return () => { try { process.kill(pid); } catch { /* already gone */ } };
  }
  // A pseudo-terminal of its own, through script(1).
  const child = spawn('script', ['-qfc', `tmux attach -t ${SESSION}`, '/dev/null'], { stdio: 'ignore', detached: true });
  return () => { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } } };
}

test('dry run in a scratch session: scrub, dialog, wake; the session outlives the launcher and a closed attached terminal; a rerun does nothing; an ended pane is replaced',
  { skip: enabled ? false : 'set NOVA_MUX_SMOKE=1 to run against the real multiplexer' }, (t) => {
    const state = testTemp('nova-launcher-smoke-');
    const hadServer = serverRunning();
    assert.notEqual(mux('has-session', '-t', SESSION).status, 0, `a ${SESSION} session is already there`);
    try {
      const first = launcher(['--keep'], state);
      assert.equal(first.status, 0, first.out);
      assert.equal(first.result.outcome, 'dry-run-passed');
      assert.equal(first.result.scrubbed, true, 'no CLAUDE* name reached the stand-in');
      const events = readFileSync(join(state, 'log.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l).event);
      assert.deepEqual(events, ['launch-sent', 'dialog-answered', 'wake-sent', 'launched', 'dry-run-passed']);

      assert.equal(mux('has-session', '-t', SESSION).status, 0, 'the session is still running after the launcher exited');
      const pane = mux('capture-pane', '-p', '-t', SESSION).stdout;
      assert.match(pane, /ECHO\[\d+\]: \[nova-internal:launcher\]/, 'the wake line reached the stand-in once its dialog was passed');

      // The owner's view: attach a client, then close its terminal. The session carries on.
      // A hidden console on Windows does not always register as a client; then only that check is skipped.
      const close = attachClient();
      let seen = false;
      try { seen = until(attached); } finally { close(); }
      if (seen) assert.ok(until(() => !attached()), 'the client is gone');
      else t.diagnostic('no attached client could be observed here; the closed-terminal check was skipped');
      assert.equal(mux('has-session', '-t', SESSION).status, 0, 'closing the attached terminal left the session running');
      assert.match(mux('capture-pane', '-p', '-t', SESSION).stdout, /ECHO\[\d+\]/, 'the stand-in is still running in it');

      const second = launcher([], state);
      assert.equal(second.result.outcome, 'already-running', second.out);

      // The program in the pane ends: the pane ends with it, and the next run starts afresh.
      mux('send-keys', '-t', SESSION, '-l', 'quit');
      mux('send-keys', '-t', SESSION, 'Enter');
      assert.ok(until(paneEnded), 'the pane ended when the stand-in ended');
      const third = launcher([], state);
      assert.equal(third.status, 0, third.out);
      assert.equal(third.result.outcome, 'dry-run-passed');
    } finally {
      mux('kill-session', '-t', SESSION);
      if (!hadServer && !(mux('ls').stdout || '').trim()) mux('kill-server');
    }
    assert.notEqual(mux('has-session', '-t', SESSION).status, 0, 'the scratch session is gone');
  });
