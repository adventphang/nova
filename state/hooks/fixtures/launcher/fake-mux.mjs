#!/usr/bin/env node
// fake-mux.mjs: a stand-in for the terminal multiplexer (psmux or tmux) in the launcher, host and restart suites. The
// code under test runs it as `node fake-mux.mjs <mux args>` when NOVA_LAUNCHER_MUX names it. It never starts a process
// or a terminal. Its shell prompt is the one the platform module knows for this OS.
//
// The world lives in one JSON file (FAKE_MUX_STATE), rewritten by every call:
//   sessions   { <name>: { screen, buffer, lines[], typed[], keys[], dead, endsShell, cwd } }  pre-seed one to show an
//              existing session
//   script     { launchPrefix, start, screens[] } — after a typed line with a `;`-separated statement starting
//              launchPrefix is submitted, the pane shows screens[start]. Each screen: { text, keys: { <key>: <next
//              index> }, onLine: <next index>, onType: <next index>, registry: 'idle' | 'busy', exits: true,
//              after: { captures: n, goto: i } }. onType moves on as soon as text is typed, before its Enter.
//              A screen with `exits` is the program ending. As in a real pane, it drops back to the shell prompt and
//              the pane stays alive, unless the launch line went on to end the shell (`...; exit`): then the pane is
//              dead.
//   registry   { dir, cwd, pid } — a screen with `registry` writes <dir>/<pid>.json as Claude Code would
//   calls      every call, in order, for the suite to read
//   exitOn     { line, enters, unlink[], procs, pid } — Claude Code's /exit, for the restart suite : once
//              `line` is in the pane's buffer and Enter has been pressed `enters` times (default 1), the program ends:
//              each path in unlink is removed (its registry entry), pid leaves the process-table fixture at procs, and
//              the pane dies. Every Enter is still recorded in keys.
//   echoLag    { captures } — the screen is slow to draw what is typed, as Claude Code's TUI can be: for that many
//              captures after a `send-keys -l`, {{input}} shows the buffer without the text just typed
//   slowCaptureMs  each capture-pane takes this long to answer, as on a busy machine
//   swallowEnters  that many Enters on a typed line in Claude Code are lost, as when a start-up session takes the
//              Enter as a pasted newline : the line stays in the input box, unsent. A key pressed while
//              echoLag still hides the typed text is recorded with unshown: true
// With FAKE_CALL_ORDER set, each call also appends `mux <command>` to that file, which the process-table stand-in
// shares, so the suite can see the order of multiplexer and process-table calls.
// A screen's text may hold {{input}}, which capture-pane fills with what is typed but not yet submitted (her input
// box); BSpace takes its last character off.
// A session may carry panePid, which list-panes gives for #{pane_pid}, and clients, the number of clients attached to it
// (list-clients prints one line for each; list-sessions gives the count as #{session_attached}). Index -1 is the pane's shell before the launch command.

import { readFileSync, writeFileSync, appendFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const file = process.env.FAKE_MUX_STATE;
const world = JSON.parse(readFileSync(file, 'utf8'));
world.calls = world.calls || [];
world.sessions = world.sessions || {};
const args = process.argv.slice(2);
world.calls.push(args);
if (process.env.FAKE_CALL_ORDER) appendFileSync(process.env.FAKE_CALL_ORDER, `mux ${args[0]}\n`);

const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const script = world.script || { screens: [] };
const SHELL = process.platform === 'win32' ? 'PS C:\\example\\nova> ' : 'sam@example:~/nova$ ';

function enter(sess, i) {
  sess.screen = i;
  sess.captures = 0;
  const sc = script.screens[i];
  if (!sc) return;
  if (sc.exits) {
    if (sess.endsShell) sess.dead = true;
    else sess.screen = -1;
    return;
  }
  if (sc.registry && world.registry) {
    const r = world.registry;
    mkdirSync(r.dir, { recursive: true });
    const path = join(r.dir, `${r.pid}.json`);
    let prev = {};
    try { prev = JSON.parse(readFileSync(path, 'utf8')); } catch { /* first write */ }
    const t = Date.now();
    writeFileSync(path, JSON.stringify({
      pid: r.pid, sessionId: 'fake-session', cwd: r.cwd, startedAt: prev.sessionId === 'fake-session' ? prev.startedAt : t, kind: 'interactive',
      status: sc.registry, updatedAt: t, statusUpdatedAt: t,
    }));
  }
}

function text(sess) {
  if (sess.screen === -1) return `${SHELL}${sess.lines.map((l) => `${l}\n${SHELL}`).join('')}${sess.buffer}`;
  const sc = script.screens[sess.screen];
  const shown = sess.lagLeft > 0 && sess.lagText && sess.buffer.endsWith(sess.lagText) ? sess.buffer.slice(0, -sess.lagText.length) : sess.buffer;
  return sc ? sc.text.replace('{{input}}', shown) : '';
}

let status = 0;
let out = '';
const cmd = args[0];
const target = opt('-t');
const sess = target ? world.sessions[target] : undefined;

if (cmd === 'has-session') {
  status = sess ? 0 : 1;
} else if (cmd === 'new-session') {
  world.sessions[opt('-s')] = { screen: -1, buffer: '', lines: [], keys: [], dead: false, cwd: opt('-c') };
} else if (cmd === 'set-option') {
  status = sess ? 0 : 1;
} else if (cmd === 'kill-session') {
  if (sess) delete world.sessions[target]; else status = 1;
} else if (cmd === 'list-panes') {
  const format = opt('-F');
  out = Object.entries(world.sessions).map(([n, s]) => (format
    ? format.replace(/#\{session_name\}/g, n).replace(/#\{pane_dead\}/g, s.dead ? '1' : '0').replace(/#\{pane_pid\}/g, String(s.panePid || 0))
    : `${n}|${s.dead ? 1 : 0}`) + '\n').join('');
} else if (cmd === 'list-clients') {
  // One line per attached client (a session's clients: n). Like real psmux, it ignores
  // -F and always prints its default line, `<tty>: <session>: <window> [WxH] ...`.
  out = Object.entries(world.sessions).flatMap(([n, s]) => Array.from({ length: Number(s.clients) || 0 }, (_, i) => `/dev/pts/${i}: ${n}: claude [117x31] (utf8) [activity=1s ago]\n`)).join('');
} else if (cmd === 'list-sessions') {
  // One line per session. -F is honoured for #{session_name} and #{session_attached} (the number of clients attached),
  // as on real psmux; without -F, its default line.
  const format = opt('-F');
  out = Object.entries(world.sessions).map(([n, s]) => (format
    ? format.replace(/#\{session_name\}/g, n).replace(/#\{session_attached\}/g, String(Number(s.clients) || 0))
    : `${n}: 1 windows (created Thu Oct 22 21:29:38 2026)${Number(s.clients) ? ' (attached)' : ''}`) + '\n').join('');
} else if (cmd === 'capture-pane') {
  if (world.slowCaptureMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, world.slowCaptureMs);
  if (!sess) status = 1;
  else {
    out = `${text(sess)}\n`;
    if (sess.lagLeft > 0) sess.lagLeft--;
    sess.captures = (sess.captures || 0) + 1;
    const sc = script.screens[sess.screen];
    if (sc && sc.after && sess.captures >= sc.after.captures) enter(sess, sc.after.goto);
  }
} else if (cmd === 'send-keys') {
  if (!sess) status = 1;
  else if (args.includes('-l')) {
    sess.buffer += args[args.length - 1];
    if (world.echoLag) { sess.lagText = args[args.length - 1]; sess.lagLeft = world.echoLag.captures; }
    const sc = script.screens[sess.screen];
    if (sc && sc.onType !== undefined) enter(sess, sc.onType);
  } else {
    const key = args[args.length - 1];
    sess.keys.push({ key, screen: sess.screen, ...(sess.lagLeft > 0 ? { unshown: true } : {}) });
    sess.lagLeft = 0;
    const sc = script.screens[sess.screen];
    const ex = world.exitOn;
    if (key === 'Enter' && ex && (sess.buffer === ex.line || sess.exitPending)) {
      if (sess.buffer) { sess.typed = [...(sess.typed || []), { line: sess.buffer, screen: sess.screen }]; sess.buffer = ''; }
      sess.exitEnters = (sess.exitEnters || 0) + 1;
      sess.exitPending = true;
      if (sess.exitEnters >= (ex.enters || 1)) {
        for (const p of ex.unlink || []) rmSync(p, { force: true });
        if (ex.procs) writeFileSync(ex.procs, JSON.stringify(JSON.parse(readFileSync(ex.procs, 'utf8')).filter((r) => Number(r.pid) !== ex.pid)));
        sess.dead = true;
        sess.exitPending = false;
      }
    } else if (key === 'Enter' && sess.screen !== -1 && sess.buffer && (world.swallowEnters || 0) > 0) {
      world.swallowEnters--;
    } else if (key === 'BSpace') {
      sess.buffer = sess.buffer.slice(0, -1);
    } else if (key === 'Enter' && sess.buffer) {
      const line = sess.buffer;
      sess.buffer = '';
      sess.lines.push(line);
      sess.typed = [...(sess.typed || []), { line, screen: sess.screen }];
      // A statement may lead with variable assignments for its command (bash: NAME='value' claude ...).
      const parts = line.split(';').map((p) => p.trim().replace(/^(?:[A-Za-z_][A-Za-z0-9_]*='[^']*'\s+)+/, ''));
      if (sess.screen === -1 && script.launchPrefix && parts.some((p) => p.startsWith(script.launchPrefix))) {
        sess.endsShell = parts[parts.length - 1] === 'exit';
        enter(sess, script.start || 0);
      } else if (sess.screen === -1 && parts[parts.length - 1] === 'exit') sess.dead = true;
      else if (sc && sc.onLine !== undefined) enter(sess, sc.onLine);
    } else if (sc && sc.keys && sc.keys[key] !== undefined) {
      enter(sess, sc.keys[key]);
    }
  }
} else {
  status = 1;
}

writeFileSync(file, JSON.stringify(world));
process.stdout.write(out);
process.exit(status);
