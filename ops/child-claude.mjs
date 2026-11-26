#!/usr/bin/env node
// child-claude.mjs: the one way Nova starts a child Claude (`claude -p`, `claude --agent <template>`, any other).
//
//   node ops/child-claude.mjs <claude arguments...>
//
// Runs `claude` with the arguments exactly as given, its input, output and exit code passed straight through, and an
// environment without the two variables only her live session may hold:
//   NOVA_LIVE           marks a session as Nova; a child carrying it would stamp itself as her (ops/clock/live.mjs).
//   TELEGRAM_STATE_DIR  points the Telegram plugin at her bot's token; a child carrying it would start a poller, and
//                       the plugin ends the running poller on start, so she would go deaf.
// Give a long prompt on standard input (`claude -p` reads it there) rather than as an argument.
//
// On Windows a claude installed as a .cmd shim runs through cmd.exe, which cannot pass a `"`, `%`, line break or trailing
// backslash (it escapes the closing quote) in an argument intact: such an argument is refused (exit 2), so put that text on standard input. No claude on PATH is
// exit 127.
//
// Node built-ins only. British English in prose and comments; American English in identifiers.

import { spawnSync } from 'node:child_process';
import { statSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const WIN = process.platform === 'win32';
const HERS = ['NOVA_LIVE', 'TELEGRAM_STATE_DIR'];

// The environment for a child Claude: everything but her two variables, in any letter case.
export function childEnv(env = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (!HERS.includes(k.toUpperCase())) out[k] = v;
  return out;
}

// claude as the shell would find it on PATH (PATHEXT order on Windows), or null.
function findClaude(env) {
  const key = Object.keys(env).find((k) => k.toUpperCase() === 'PATH');
  const dirs = String((key && env[key]) || '').split(delimiter).filter(Boolean);
  const exts = WIN ? String(env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((e) => e.toLowerCase()) : [''];
  for (const d of dirs) {
    for (const e of exts) {
      const p = join(d.replace(/^"(.*)"$/, '$1'), `claude${e}`);
      try { if (statSync(p).isFile()) return p; } catch { /* not here */ }
    }
  }
  return null;
}

export function main(args, env = process.env) {
  const clean = childEnv(env);
  const bin = findClaude(clean);
  if (!bin) { process.stderr.write('child-claude: claude is not on PATH\n'); return 127; }
  const shim = WIN && /\.(cmd|bat)$/i.test(bin);
  let r;
  if (shim) {
    const bad = args.find((a) => /["%\r\n]|\\$/.test(a));
    if (bad !== undefined) {
      process.stderr.write('child-claude: an argument holds a ", %, line break or trailing backslash, which cmd.exe cannot pass intact: put that text on standard input\n');
      return 2;
    }
    r = spawnSync(`"${bin}" ${args.map((a) => `"${a}"`).join(' ')}`, { stdio: 'inherit', env: clean, shell: true, windowsHide: true });
  } else {
    r = spawnSync(bin, args, { stdio: 'inherit', env: clean, windowsHide: true });
  }
  if (r.error) { process.stderr.write(`child-claude: ${r.error.message}\n`); return 1; }
  return r.status === null ? 1 : r.status;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main(process.argv.slice(2)));
