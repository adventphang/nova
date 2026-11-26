#!/usr/bin/env node
// inline-script-guard.mjs: Claude Code **PreToolUse** hook. Mechanical backstop for MANUAL rule (4): scripts longer
// than one line are written to a scratchpad file and run by absolute path, never passed inline.
//
// Refuses (exit 2, one-line stderr reason prefixed "inline-script-guard: ") a Bash call whose command carries
//   - a heredoc body of more than 30 lines (data heredocs into `git commit` / `gh` included, no exemption), or
//   - a `node -e/--eval/-p/--print` or `python/python3/py -c` inline-code argument spanning more than one physical line.
// Allows with exit 0 and NOTHING on stdout. Fails open (exit 0, no output) on its own error, unparseable stdin, a missing
// or non-string tool_input.command, or any tool_name other than Bash. It reads only the hook's stdin: no files, no
// environment, no state dir. Subagent calls (agent_id) are treated exactly like the main session.
//
// Registered in .claude/settings.json. A backstop only: the harness lets the call through when
// this hook times out (fails open), so MANUAL rule (4) still binds the writer.
//
// Node built-ins only.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export const MAX_HEREDOC_LINES = 30;

const HEREDOC_REASON =
  'heredoc body is over 30 lines; Write the script to the scratchpad and run it by absolute path ' +
  '(for git commit use `git commit -F <file>`, for gh use `--body-file <file>`)';
const INLINE_REASON =
  'inline node -e/python -c code spans several lines; Write the script to the scratchpad and run it by absolute path';

// <<WORD, <<-WORD, <<'WORD', <<"WORD". A third "<" (here-string) or a non-identifier (arithmetic) does not match.
// Also <<\WORD (backslash-quoted) and hyphenated words (<<END-X): bash takes the whole run as the delimiter.
const HEREDOC_OPENER = /<<(-?)[ \t]*(?:(['"])([A-Za-z_][A-Za-z0-9_-]*)\2|\\?([A-Za-z_][A-Za-z0-9_-]*))/g;

// True when the "<<" at idx sits inside arithmetic. "$((" opens arithmetic until the next "))". A bare "((" counts only at
// a token start AND when its matching "))" is later on the same line, spanning idx ("(( c = a << b ))"). A "((" inside
// an earlier heredoc body, or in plain code such as "map((x) => ...)" or "((cd a && ls) | wc -l)", never counts.
function insideArithmetic(text, idx, regions) {
  const lineStart = text.lastIndexOf('\n', idx - 1) + 1;
  let eol = text.indexOf('\n', idx);
  if (eol === -1) eol = text.length;
  let p = text.indexOf('((', lineStart);
  while (p !== -1 && p < idx) {
    if (!regions.some(([s, e]) => p >= s && p < e)) {
      if (text[p - 1] === '$') {
        const close = text.indexOf('))', p + 2);
        if (close === -1 || close >= idx) return true;
      } else if (p === lineStart || /[\s;&|(]/.test(text[p - 1])) {
        const close = text.indexOf('))', p + 2);
        if (close !== -1 && close < eol && close >= idx) return true;
      }
    }
    p = text.indexOf('((', p + 1);
  }
  return false;
}

// Finds every TERMINATED heredoc. An opener whose terminator line never appears is not a heredoc (bash rejects it), so it
// is skipped: quoted "<<EOF" text, "a << b" and "cout << endl" never count the rest of the command as a body.
// Returns { long: boolean, regions: [start, end) body spans including the terminator line }.
function scanHeredocs(cmd) {
  const re = new RegExp(HEREDOC_OPENER.source, 'g');
  const regions = [];
  const nextFree = new Map(); // newline index ending the opener line -> where the next body on that line starts
  // A scan from `start` that found no terminator line proves no terminator exists at or after it, so a later opener with the
  // same word and tab mode that starts at or after that point cannot terminate either: skip it (keeps the scan linear).
  const failedFrom = new Map(); // tab mode + word -> earliest start already scanned to the end without a terminator
  const lastNl = cmd.lastIndexOf('\n');
  let long = false;
  let m;
  while ((m = re.exec(cmd)) !== null) {
    if (lastNl < m.index + m[0].length) continue; // no newline after the opener: no body at all (and no per-opener scan)
    if (m.index > 0 && cmd[m.index - 1] === '<') continue;
    if (insideArithmetic(cmd, m.index, regions)) continue;
    if (regions.some(([s, e]) => m.index >= s && m.index < e)) continue;
    const stripTabs = m[1] === '-';
    const word = m[3] ?? m[4];
    const nl = cmd.indexOf('\n', m.index + m[0].length);
    if (nl === -1) continue; // no body at all
    const start = nextFree.has(nl) ? nextFree.get(nl) : nl + 1;
    const failKey = (stripTabs ? '-' : '+') + word;
    if (failedFrom.has(failKey) && start >= failedFrom.get(failKey)) continue;
    let pos = start;
    let count = 0;
    let end = -1;
    while (pos <= cmd.length) {
      let next = cmd.indexOf('\n', pos);
      const lineEnd = next === -1 ? cmd.length : next;
      const line = cmd.slice(pos, lineEnd).replace(/\r$/, '');
      const cmp = stripTabs ? line.replace(/^\t+/, '') : line;
      if (cmp === word) { end = next === -1 ? cmd.length : next + 1; break; }
      if (next === -1) break;
      count++;
      pos = next + 1;
    }
    if (end === -1) { // unterminated: not a heredoc
      if (!failedFrom.has(failKey) || start < failedFrom.get(failKey)) failedFrom.set(failKey, start);
      continue;
    }
    if (count > MAX_HEREDOC_LINES) long = true;
    regions.push([start, end]);
    nextFree.set(nl, end);
  }
  return { long, regions };
}

function cutRegions(cmd, regions) {
  let out = '';
  let at = 0;
  for (const [s, e] of [...regions].sort((x, y) => x[0] - y[0])) {
    if (s < at) continue;
    out += cmd.slice(at, s);
    at = e;
  }
  return out + cmd.slice(at);
}

// Options between the interpreter and the inline flag: flags, flags with =value (--input-type=module), and options taking a
// separate value (python -X/-W; node -r/-C/--require/--import/--loader/--env-file/--conditions). The interpreter may be a
// quoted path ("C:/Program Files/nodejs/node.exe" -e) or python3.11 style; the flag may be -pe/-ep or --eval=/--print=.
// Any number of options may be skipped (no cap: a cap would let through shapes the guard refused before). Known, logged
// limitation: a pathological run of thousands of options scans quadratically when each match is refused-by-flag and its span
// holds a newline; the common shape (a long run, no newline in the span) is linear, see multilineInline. Not covered (cheap-case cut): an unclosed "$((".
const INTERPRETER = /(?:^|[\s;&|(`\/\\'"])(node|python(?:3(?:\.\d+)?)?|py)(?:\.exe)?\b['"]?((?:[ \t]+(?:(?:-[XWrC]|--(?:require|import|loader|experimental-loader|env-file|conditions))[ \t]+[^\s'"-]\S*|-[A-Za-z0-9.-]+(?:=[^\s'"]+)?))*?)[ \t]+(--(?:eval|print)=|(?:-e|--eval|-p|--print|-pe|-ep|-c)(?=[ \t'"]|$))/g;

function multilineInline(cmd) {
  const re = new RegExp(INTERPRETER.source, 'g');
  let m;
  while ((m = re.exec(cmd)) !== null) {
    const prog = m[1];
    const flag = m[3];
    const ok = prog === 'node' ? flag !== '-c' : flag === '-c';
    // A non-refusing path retries from the next character: an outer interpreter's option run can swallow a later
    // interpreter token, and resuming at the match end would skip a nested call that is refused on its own. The index
    // strictly increases on every retry (m.index + 1 > the previous m.index, and a match end is past its index), which is
    // why the loop ends. The one longer jump is below, once the span is known to hold no newline.
    let i = m.index + m[0].length;
    while (i < cmd.length && (cmd[i] === ' ' || cmd[i] === '\t')) i++;
    const q = cmd[i];
    let span = '';
    if (i >= cmd.length) {
      // nothing follows the flag: no span
    } else if (q === '"' || q === "'") {
      let j = i + 1;
      while (j < cmd.length) {
        if (q === '"' && cmd[j] === '\\') { j += 2; continue; }
        if (cmd[j] === q) break;
        j++;
      }
      span = cmd.slice(i + 1, j);
    } else {
      const end = cmd.slice(i).search(/\s/);
      span = end === -1 ? cmd.slice(i) : cmd.slice(i, i + end);
    }
    if (span.includes('\n')) {
      if (ok) return true;
      re.lastIndex = m.index + 1;
      continue;
    }
    // No newline in the span: any interpreter token inside this option run starts its own run at a token boundary of this
    // one, reaches the same flag and so the same span, and is allowed too, whatever its name. Resume after the match, not
    // at the next character: this keeps '-X py ' repeated n times linear instead of quadratic.
    re.lastIndex = Math.max(m.index + 1, m.index + m[0].length);
  }
  return false;
}

// Pure decision: returns a one-line reason to refuse, or null to allow.
export function decide(input) {
  if (!input || typeof input !== 'object') return null;
  if (input.tool_name !== 'Bash') return null;
  const cmd = input.tool_input && input.tool_input.command;
  if (typeof cmd !== 'string') return null;
  const { long, regions } = scanHeredocs(cmd);
  if (long) return HEREDOC_REASON;
  if (multilineInline(cmd.length && regions.length ? cutRegions(cmd, regions) : cmd)) return INLINE_REASON;
  return null;
}

function main() {
  try {
    const input = JSON.parse(readFileSync(0, 'utf8'));
    const reason = decide(input);
    if (reason) {
      process.stderr.write(`inline-script-guard: ${reason}\n`);
      process.exitCode = 2;
    }
  } catch {
    // Fail open, silently.
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) main();
