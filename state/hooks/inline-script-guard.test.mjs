import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { decide } from '../../.claude/hooks/inline-script-guard.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const HOOK = resolve(HERE, '..', '..', '.claude', 'hooks', 'inline-script-guard.mjs').replace(/\\/g, '/');

const bash = (command, extra = {}) => ({ tool_name: 'Bash', tool_input: { command }, ...extra });
const body = (n) => Array.from({ length: n }, (_, i) => `line ${i + 1}`).join('\n');
const heredoc = (n, open = "<<'EOF'", term = 'EOF', pre = 'cat') => `${pre} ${open}\n${body(n)}\n${term}\n`;

function run(stdin) {
  const r = spawnSync(process.execPath, [HOOK], { input: stdin, encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test('heredoc: 30 lines pass, 31 refused', () => {
  assert.equal(decide(bash(heredoc(30))), null);
  assert.match(decide(bash(heredoc(31))), /30 lines/);
});

test('heredoc quoting forms', () => {
  for (const open of ['<<EOF', "<<'EOF'", '<<"EOF"']) {
    assert.equal(decide(bash(heredoc(30, open))), null, open);
    assert.ok(decide(bash(heredoc(31, open))), open);
  }
});

test('heredoc <<- with tab-indented terminator', () => {
  assert.equal(decide(bash(heredoc(30, '<<-EOF', '\t\tEOF'))), null);
  assert.ok(decide(bash(heredoc(31, '<<-EOF', '\t\tEOF'))));
});

test('heredoc nested in bash -c "..."', () => {
  const cmd = `bash -c "cat <<'EOF'\n${body(122)}\nEOF\n"`;
  assert.ok(decide(bash(cmd)));
  assert.equal(decide(bash(`bash -c "cat <<'EOF'\n${body(5)}\nEOF\n"`)), null);
});

// Round 1: changed from "counts to the end" (refuse) to PASS; an unterminated opener is not a heredoc.
test('heredoc without terminator is not a heredoc', () => {
  assert.equal(decide(bash(`cat <<EOF\n${body(40)}\n`)), null);
  assert.equal(decide(bash(`cat <<EOF\n${body(10)}\n`)), null);
});

test('non-heredoc "<<" shapes with a long tail pass', () => {
  assert.equal(decide(bash(`gh pr create --body "see <<EOF here\n${body(40)}"`)), null);
  assert.equal(decide(bash(`gh pr create --body "cout << endl;\n${body(40)}"`)), null);
  assert.equal(decide(bash(`echo 'x <<EOF'\n${body(40)}\n`)), null);
  assert.equal(decide(bash(`(( c = a << b ))\n${body(40)}\n`)), null);
});

test('heredoc body mentioning multi-line python -c passes', () => {
  assert.equal(decide(bash(`cat > f.md <<'EOF'\nrun python -c "a\nb"\nEOF\n`)), null);
});

test('inline option forms are refused when multi-line', () => {
  assert.ok(decide(bash('node --input-type=module -e "a;\nb"')));
  assert.ok(decide(bash('python -X utf8 -c "a\nb"')));
  assert.ok(decide(bash('py -3 -c "a\nb"')));
});

test('script named *.py with -c is not py -c', () => {
  assert.equal(decide(bash('python tool.py -c "a\nb"')), null);
  assert.equal(decide(bash('tool.py -c "a\nb"')), null);
});

test('two openers on one line are both measured', () => {
  assert.ok(decide(bash(`cat <<A <<B\nx\nA\n${body(40)}\nB\n`)));
  assert.equal(decide(bash(`cat <<A <<B\nx\nA\ny\nB\n`)), null);
});

test('git commit heredoc over 30 lines is refused and suggests -F', () => {
  const r = decide(bash(`git commit -F - <<'EOF'\n${body(40)}\nEOF\n`));
  assert.match(r, /git commit -F/);
});

test('here-string and arithmetic shifts pass', () => {
  assert.equal(decide(bash(`cat <<< "${body(50)}"`)), null);
  assert.equal(decide(bash('echo $((1<<4))')), null);
  assert.equal(decide(bash('x=$((a<<b))\n' + body(50))), null);
  assert.equal(decide(bash('echo $((x<<2))')), null);
});

// Round 2: an earlier unrelated "((" must not hide a later real heredoc.
test('stray "((" earlier does not hide a long heredoc', () => {
  const long = (pre) => `${pre}\n${body(40)}\nEOF`;
  assert.ok(decide(bash(`cat > a.mjs <<'EOF'\nconst y = arr.map((x) => x * 2);\nEOF\n` + long("cat > b.mjs <<'EOF'"))));
  assert.ok(decide(bash(`python -c "print((1, 2)[0])" && ` + long("cat > f.py <<'EOF'"))));
  assert.ok(decide(bash(`((cd a && ls) | wc -l) ; ` + long('cat <<EOF'))));
  assert.ok(decide(bash(`gh issue create --title "fix ((x)" --body-file - ` + long("<<'EOF'"))));
});

test('same-line arithmetic with a long tail still passes', () => {
  assert.equal(decide(bash(`(( c = a << b ))\n${body(40)}\nEOF\n`)), null);
  assert.equal(decide(bash(`echo $((1<<4))\n${body(40)}\nEOF\n`)), null);
});

test('multi-line git commit -m with no heredoc passes', () => {
  assert.equal(decide(bash(`git commit -m "${body(40)}"`)), null);
});

test('one-line interpreter code passes', () => {
  assert.equal(decide(bash('node -e "console.log(1)"')), null);
  assert.equal(decide(bash("python -c 'print(1)'")), null);
  assert.equal(decide(bash('py -c "print(1)"')), null);
  assert.equal(decide(bash('python3 -c "print(1)"')), null);
  assert.equal(decide(bash('node -p "1+1"')), null);
  assert.equal(decide(bash('node -e "console.log(1);\\nconsole.log(2)"')), null);
});

test('multi-line interpreter code refused', () => {
  assert.ok(decide(bash('node -e "console.log(1);\nconsole.log(2)"')));
  assert.ok(decide(bash("node --eval 'a;\nb'")));
  assert.ok(decide(bash('node --print "1+\n1"')));
  assert.ok(decide(bash("python -c 'import os\nprint(1)'")));
  assert.ok(decide(bash('py -c "import os\nprint(1)"')));
  assert.ok(decide(bash('python3 -c "import os\nprint(1)"')));
  assert.ok(decide(bash('node --no-warnings -e "a;\nb"')));
  assert.match(decide(bash('python3 -c "a\nb"')), /absolute path/);
});

test('node -c and python -e are not inline-code forms', () => {
  assert.equal(decide(bash('node -c "a\nb"')), null);
  assert.equal(decide(bash('python -e "a\nb"')), null);
});

test('non-Bash tool passes', () => {
  assert.equal(decide({ tool_name: 'Write', tool_input: { command: heredoc(100) } }), null);
  assert.equal(decide({ tool_name: 'PowerShell', tool_input: { command: heredoc(100) } }), null);
});

test('agent_id is handled like the main session', () => {
  assert.ok(decide(bash(heredoc(31), { agent_id: 'abc' })));
  assert.equal(decide(bash(heredoc(5), { agent_id: 'abc' })), null);
});

test('entrypoint: refusal is exit 2, prefixed one-line stderr, empty stdout', () => {
  const r = run(JSON.stringify(bash(heredoc(31))));
  assert.equal(r.code, 2);
  assert.equal(r.out, '');
  assert.match(r.err, /^inline-script-guard: [^\n]+\n$/);
});

test('entrypoint: allow is exit 0 with nothing on stdout', () => {
  const r = run(JSON.stringify(bash(heredoc(5))));
  assert.equal(r.code, 0);
  assert.equal(r.out, '');
});

test('entrypoint: fails open on garbage, empty and missing command', () => {
  for (const s of ['not json', '', '{}', 'null', JSON.stringify({ tool_name: 'Bash' }),
    JSON.stringify({ tool_name: 'Bash', tool_input: { command: 42 } }),
    JSON.stringify({ tool_name: 'Write', tool_input: { command: heredoc(100) } })]) {
    const r = run(s);
    assert.equal(r.code, 0, s);
    assert.equal(r.out, '', s);
    assert.equal(r.err, '', s);
  }
});

// The arithmetic skip is only exercised when the "<<" word has a terminator line (a bare "b" / "x").
test('arithmetic skip: terminated word after << inside arithmetic is not a heredoc', () => {
  assert.equal(decide(bash(`(( c = a << b ))\n${body(40)}\nb\n`)), null);
  assert.equal(decide(bash(`echo $((1<<x))\n${body(40)}\nx\n`)), null);
  assert.equal(decide(bash(`x=$((a<<b))\n${body(40)}\nb\n`)), null);
  // control: the same text outside arithmetic is a real long heredoc
  assert.ok(decide(bash(`cat <<b\n${body(40)}\nb\n`)));
});

test('heredoc: backslash-quoted and hyphenated delimiters', () => {
  assert.ok(decide(bash(heredoc(31, '<<\\EOF'))));
  assert.equal(decide(bash(heredoc(30, '<<\\EOF'))), null);
  assert.ok(decide(bash(heredoc(31, '<<END-X', 'END-X'))));
  assert.equal(decide(bash(heredoc(30, '<<END-X', 'END-X'))), null);
  assert.ok(decide(bash(heredoc(31, "<<'END-X'", 'END-X'))));
  assert.ok(decide(bash(heredoc(31, '<<-END-X', '\tEND-X'))));
});

test('inline: quoted interpreter path', () => {
  assert.ok(decide(bash('"C:/Program Files/nodejs/node.exe" -e "a;\nb"')));
  assert.ok(decide(bash("'C:/Program Files/Python311/python.exe' -c 'a\nb'")));
  assert.equal(decide(bash('"C:/Program Files/nodejs/node.exe" -e "a;b"')), null);
});

test('inline: pythonN.M', () => {
  assert.ok(decide(bash('python3.11 -c "a\nb"')));
  assert.equal(decide(bash('python3.11 -c "print(1)"')), null);
  assert.equal(decide(bash('python3.11 -e "a\nb"')), null);
});

test('inline: node --eval=, --print=, -pe', () => {
  assert.ok(decide(bash('node --eval="a;\nb"')));
  assert.ok(decide(bash("node --print='1+\n1'")));
  assert.ok(decide(bash('node -pe "1+\n1"')));
  assert.equal(decide(bash('node --eval="a;b"')), null);
  assert.equal(decide(bash('node -pe "1+1"')), null);
});

test('inline: node options with a separate value before -e', () => {
  assert.ok(decide(bash('node -r dotenv/config -e "a;\nb"')));
  assert.ok(decide(bash('node --require dotenv/config --import x.mjs -e "a;\nb"')));
  assert.equal(decide(bash('node -r dotenv/config -e "a;b"')), null);
  assert.equal(decide(bash('node script.js -r dotenv/config -e "a;\nb"')), null);
});

// A real shape: a subagent ran `cat >> <path> <<'EOF'` with a 264-line body
// of backticks, ${...} and quotes, then `EOF`, then `cd ... && node ... | grep | head`. This guard REFUSES that shape
// (below, by decide() and by the spawned hook). It still ran because the harness timed the PreToolUse hooks out
// (5000 ms, ~39 s stall) and lets the call through when a hook times out: the guard never got to answer.
test('the cat-append shape: cat >> path <<EOF, long body with backticks and ${}, trailing && pipeline, is refused', () => {
  const lines = Array.from({ length: 60 }, (_, i) =>
    `  const s${i} = \`row \${${i}} it's "q" \${x.map((y) => \`<\${y}>\`).join('')}\`; // 'quoted' \`tick\``);
  const cmd = "cat >> C:/x/parse.test.mjs <<'EOF'\n" + lines.join('\n') + '\nEOF\n' +
    'cd C:/x && node a.test.mjs 2>&1 | grep -v "^✔" | head -120';
  assert.match(decide(bash(cmd)), /30 lines/);
  const r = run(JSON.stringify(bash(cmd)));
  assert.equal(r.code, 2);
  assert.equal(r.out, '');
  assert.match(r.err, /^inline-script-guard: heredoc body is over 30 lines/);
});

test('inline: py launcher with a dotted version option', () => {
  assert.ok(decide(bash('py -3.11 -c "a\nb"')));
  assert.ok(decide(bash('py -3.11-64 -c "a\nb"')));
  assert.equal(decide(bash('py -3.11 -c "a;b"')), null);
});

test('inline: backtick command substitution before the interpreter', () => {
  assert.ok(decide(bash('x=`node -e "a\nb"`')));
  assert.ok(decide(bash('x=`python3 -c "a\nb"`')));
  assert.equal(decide(bash('x=`node -e "a;b"`')), null);
});

test('inline: quoted interpreter name at command position', () => {
  assert.ok(decide(bash('"node" -e "a\nb"')));
  assert.ok(decide(bash("'node' -e 'a\nb'")));
  assert.ok(decide(bash('"python" -c "a\nb"')));
});

test('inline: 20 options before -e still refused', () => {
  const opts = Array.from({ length: 20 }, (_, i) => `--flag${i}`).join(' ');
  assert.ok(decide(bash(`node ${opts} -e "a\nb"`)));
});

test('inline: long option runs (30 flags, 25 -X pairs) before -e are refused (no cap)', () => {
  const flags = Array.from({ length: 30 }, (_, i) => `--f${i}`).join(' ');
  assert.ok(decide(bash(`node ${flags} -e "a\nb"`)));
  const pairs = '-X v '.repeat(25);
  assert.ok(decide(bash(`node ${pairs}-e "a\nb"`)));
});

// Hostile input must stay fast, or the harness times the hook out and the call goes through unchecked.
// Bounds are generous (a quadratic scan takes seconds at ~100 KB; this one takes a few ms) so the pins do not flake.
test('timing: 112 KB of unterminated "cout << endl;" openers (multi-line and one-line) is fast', () => {
  for (const sep of ['\n', '']) {
    const cmd = 'cout << endl;'.concat(sep).repeat(200000 / 14);
    const t = performance.now();
    assert.equal(decide(bash(cmd)), null);
    assert.ok(performance.now() - t < 500, `${sep ? 'multi-line' : 'one-line'} took ${performance.now() - t} ms`);
  }
});

test('timing: a long run of "-X py" options before -e is fast, and still allowed or refused as before', () => {
  const t = performance.now();
  assert.equal(decide(bash('py ' + '-X py '.repeat(200000 / 6) + '-e x')), null);
  assert.equal(decide(bash('python ' + '-X py '.repeat(200000 / 6) + '-c "a;b"')), null);
  assert.ok(performance.now() - t < 500, `took ${performance.now() - t} ms`);
  // the skipped retry must not hide a multi-line call
  assert.ok(decide(bash('python ' + '-X py '.repeat(50) + '-c "a\nb"')));
  assert.ok(decide(bash('py ' + '-X node '.repeat(50) + '-e "a\nb"')));
});

test('heredoc: an unterminated opener does not hide a later terminated one of the same word', () => {
  assert.ok(decide(bash(`cat <<EOF\nx\ncat <<-EOF\n${body(40)}\nEOF\n`)));
  assert.ok(decide(bash(`echo a << b\n${body(2)}\ncat <<b\n${body(40)}\nb\n`)));
});

test('inline: a nested call swallowed as an outer option value is still refused (retry from the next character)', () => {
  assert.ok(decide(bash('`python -r node -e "a\nb"')));
  assert.ok(decide(bash('py -3.11 -X x;node -e "a\nb"')));
  assert.ok(decide(bash('python -a -r node -e "a\nb"')));
});
