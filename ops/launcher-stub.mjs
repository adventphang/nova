#!/usr/bin/env node
// launcher-stub.mjs: the stand-in for Claude Code in a launcher dry run (node ops/launcher.mjs --dry-run). It is NOT
// Claude Code and never starts it.
//
// It draws a development-channel-style dialog (a title, two body lines, a Channels line, two options and a key hint),
// takes Enter for the highlighted option (arrows move it, Esc cancels), then reports how many CLAUDE* names its
// environment still holds (names counted, never values) and echoes each line it is sent, so the dry run can check the
// pane scrub, the dialog answer and the wake line end to end in a real multiplexer pane. "quit" ends it.
//
// Usage: node ops/launcher-stub.mjs [--channels <list>]
//
// Node built-ins only. British English in prose.

const argv = process.argv.slice(2);
const at = argv.indexOf('--channels');
const channels = at >= 0 && argv[at + 1] ? argv[at + 1] : 'none';
const opts = ['I am using this for local development', 'Exit'];
let sel = 0;
const out = (s) => process.stdout.write(s);

function show() {
  out('\x1b[2J\x1b[H');
  out('WARNING: Loading development channels\n\n');
  out('--dangerously-load-development-channels is for local channel development only. Do not use this option to run channels you have downloaded off the internet.\n');
  out('Please use --channels to run a list of approved channels.\n');
  out(`Channels: ${channels}\n\n`);
  opts.forEach((o, i) => out(` ${i === sel ? '>' : ' '} ${i + 1}. ${o}\n`));
  out('\n Enter to confirm, Esc to cancel\n');
}

function ready() {
  out('\x1b[2J\x1b[H');
  if (sel !== 0) { out('STUB-EXIT: dialog cancelled\n'); process.exit(0); }
  const names = Object.keys(process.env).filter((k) => /^CLAUDE/i.test(k)).length;
  out(`ENV-CLAUDE-NAMES: ${names}\n`);
  out('STUB-READY: type lines; "quit" ends\n');
  let buf = '';
  process.stdin.on('data', (chunk) => {
    for (const ch of chunk.toString('utf8')) {
      if (ch === '\r' || ch === '\n') {
        out('\n');
        if (buf === 'quit') { out('STUB-EXIT\n'); process.exit(0); }
        out(`ECHO[${buf.length}]: ${buf}\n`);
        buf = '';
      } else if (ch === '\x7f' || ch === '\b') {
        if (buf) { buf = buf.slice(0, -1); out('\b \b'); }
      } else if (ch === '\x03') {
        process.exit(130);
      } else if (ch >= ' ') {
        buf += ch;
        out(ch);
      }
    }
  });
}

if (!process.stdin.isTTY) {
  out('STUB-EXIT: no terminal\n');
  process.exit(1);
}
process.stdin.setRawMode(true);
process.stdin.resume();
show();
const onKey = (chunk) => {
  const k = chunk.toString('utf8');
  if (k === '\x1b[B') { sel = Math.min(sel + 1, opts.length - 1); show(); return; }
  if (k === '\x1b[A') { sel = Math.max(sel - 1, 0); show(); return; }
  if (k === '\x1b') { sel = 1; }
  else if (k !== '\r' && k !== '\n') { if (k === '\x03') process.exit(130); return; }
  process.stdin.off('data', onKey);
  ready();
};
process.stdin.on('data', onKey);
