// self-improve-apply.test.mjs: the Night loop's path gate (self-improve-apply.mjs).
// Run: node --test state/hooks/self-improve-apply.test.mjs   (or: node state/hooks/test-all.mjs)
//
// Pins what the gate refuses: the guarded set (APPROVALS.md, EXCLUSIONS.md, settings.local.json,
// the gate guard, the gate itself), a change to the Directive's gate section, a settings.json that
// drops the gate-guard wiring, paths outside the repo and secret-shaped added lines; and what it
// lets through: everything else, including the rest of the Directive, settings, tests and the runner.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, writeFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { testTemp } from './test-temp.mjs';

import {
  checkPaths, checkRange, normalisePath, covers, secretHits, carriesSecret, gateRegion,
  gateRegionChanged, settingsKeepGuard, novaChatIdChanged, GATE_BEGIN, GATE_END, GUARD_MATCHER,
} from './self-improve-apply.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SCRIPT = join(HERE, 'self-improve-apply.mjs');
const REPO = resolve(HERE, 'no-such-test-repo');
const check = (...paths) => checkPaths(paths, { repoDir: REPO });

const DIRECTIVE = (gate = 'Send, Post, Spend and Destroy wait for the owner.', rest = 'Who you are.') =>
  `# Directive\n\n${rest}\n\n${GATE_BEGIN}\n## The gate\n\n${gate}\n${GATE_END}\n\n## Honesty\n`;
const SETTINGS = (extra = {}) => JSON.stringify({
  model: 'claude-opus-5-5',
  hooks: {
    PreToolUse: [
      { matcher: GUARD_MATCHER, hooks: [{ type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/gate-guard.mjs"', timeout: 10 }] },
      { matcher: '^Bash$', hooks: [{ type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/inline-script-guard.mjs"' }] },
    ],
  },
  ...extra,
}, null, 2);

// --- paths ------------------------------------------------------------------

test('every path of the guarded set is refused, with a reason naming it', () => {
  for (const p of ['APPROVALS.md', 'EXCLUSIONS.md', '.claude/settings.local.json', '.claude/hooks/gate-guard.mjs',
    'state/hooks/self-improve-apply.mjs', 'state/hooks/memory-turns.mjs', 'state/hooks/nova-config.mjs']) {
    const r = check(p);
    assert.equal(r.ok, false, `${p} must be refused`);
    assert.match(r.reasons[0], /never merged by the Night loop/);
  }
});

test('everything else is editable: Manual, procedures, skills, crons, tests, the runner, ops', () => {
  for (const p of ['MANUAL.md', 'procedures/self-improve.md', 'crons.json', '.claude/skills/nova-ship-it/SKILL.md',
    '.claude/commands/recall.md', '.claude/agents/nova-worker.md', '.claude/hooks/inline-script-guard.mjs',
    'state/hooks/test-all.mjs', 'state/hooks/mutation-checks.mjs', 'state/hooks/apply.mjs', 'state/hooks/fixtures/x.json',
    'ops/clock/host.mjs', '.gitignore']) {
    assert.deepEqual(check(p), { ok: true, reasons: [] }, `${p} must be editable`);
  }
});

test('in range mode CLAUDE.md and settings.json are judged by content, so the path rule passes them', () => {
  assert.equal(check('CLAUDE.md').ok, true);
  assert.equal(check('.claude/settings.json').ok, true);
});

test('one refused path among allowed ones refuses the lot, and every refused path is named', () => {
  const r = check('MANUAL.md', 'APPROVALS.md', 'procedures/x.md', 'EXCLUSIONS.md');
  assert.equal(r.ok, false);
  assert.equal(r.reasons.length, 2);
  assert.match(r.reasons.join('\n'), /APPROVALS\.md/);
  assert.match(r.reasons.join('\n'), /EXCLUSIONS\.md/);
});

test('./ and backslashes are tolerated; case folds only on Windows', () => {
  assert.equal(check('./APPROVALS.md').ok, false);
  assert.equal(check('.claude\\hooks\\gate-guard.mjs').ok, false);
  assert.equal(check('approvals.md').ok, process.platform !== 'win32');
});

test('a file entry does not cover a longer name that merely starts with it', () => {
  assert.equal(check('APPROVALS.md.bak').ok, true);
  assert.equal(check('.claude/hooks/gate-guard.mjs.orig').ok, true);
});

test('paths that climb out of the repo, or lie outside it, are refused', () => {
  assert.equal(check('../elsewhere.md').ok, false);
  assert.equal(check('docs/../../x').ok, false);
  assert.equal(check(resolve(REPO, '..', 'somewhere-else', 'x.md')).ok, false);
  assert.equal(check(join(REPO, 'MANUAL.md')).ok, true);
  assert.equal(check(join(REPO, 'APPROVALS.md')).ok, false);
});

test('E4: on Windows a spelling Windows rewrites is refused outright, whatever it names', () => {
  const win = (...paths) => checkPaths(paths, { repoDir: REPO, platform: 'win32' });
  for (const p of ['APPROV~1.MD', 'APPROVALS.md::$DATA', 'APPROVALS.md:$DATA', 'APPROVALS.md.', 'APPROVALS.md ',
    '.claude./settings.local.json', 'CLAUDE~1/hooks/gate-guard.mjs', 'docs/notes.md:hidden', 'MANUAL.md.']) {
    const r = win(p);
    assert.equal(r.ok, false, JSON.stringify(p));
    assert.match(r.reasons[0], /Windows rewrites/, p);
  }
  assert.equal(win('MANUAL.md', './procedures/x.md', 'docs/adr/0005.md').ok, true, 'plain paths');
  assert.equal(checkPaths(['notes.md.'], { repoDir: REPO, platform: 'linux' }).ok, true, 'on Linux a trailing dot is just a name');
});

test('E4: a path through a symlinked or junctioned folder in the checkout is judged by what it reaches', () => {
  const repo = testTemp('nova-apply-alias-');
  writeFileSync(join(repo, 'APPROVALS.md'), 'x\n');
  mkdirSync(join(repo, 'docs'));
  symlinkSync(repo, join(repo, 'docs', 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  const r = checkPaths(['docs/alias/APPROVALS.md'], { repoDir: repo });
  assert.equal(r.ok, false);
  assert.match(r.reasons[0], /APPROVALS\.md/);
  assert.equal(checkPaths(['docs/alias/CLAUDE.md'], { repoDir: repo, mode: 'paths' }).ok, false, 'content-checked through the alias');
  assert.equal(checkPaths(['docs/alias/MANUAL.md'], { repoDir: repo }).ok, true, 'an unguarded file through the alias');
  const outside = testTemp('nova-apply-elsewhere-');
  symlinkSync(outside, join(repo, 'vendor'), process.platform === 'win32' ? 'junction' : 'dir');
  assert.equal(checkPaths(['vendor/APPROVALS.md'], { repoDir: repo }).ok, true, 'an alias leaving the repo is judged by its own name');
});

test('normalisePath and covers', () => {
  assert.equal(normalisePath(join(REPO, 'a', 'b.md'), REPO), 'a/b.md');
  assert.equal(normalisePath('./a//b.md', REPO), 'a/b.md');
  assert.equal(normalisePath('', REPO), null);
  assert.equal(covers('docs/', 'docs/adr/x.md'), true);
  assert.equal(covers('docs', 'docs/adr/x.md'), true);
  assert.equal(covers('docs/', 'docs-old/x.md'), false);
});

test('paths-file mode refuses CLAUDE.md and settings.json, which it cannot compare', () => {
  for (const p of ['CLAUDE.md', '.claude/settings.json']) {
    const r = checkPaths([p], { repoDir: REPO, mode: 'paths' });
    assert.equal(r.ok, false, p);
    assert.match(r.reasons[0], /without --base/);
  }
  assert.equal(checkPaths(['MANUAL.md'], { repoDir: REPO, mode: 'paths' }).ok, true);
});

// --- content rules ------------------------------------------------------------

test('gateRegion: the marker lines and what lies between; null when a marker is missing or doubled', () => {
  const r = gateRegion(DIRECTIVE());
  assert.ok(r.startsWith(GATE_BEGIN) && r.endsWith(GATE_END));
  assert.match(r, /wait for the owner/);
  assert.equal(gateRegion('# no markers\n'), null);
  assert.equal(gateRegion(`${GATE_BEGIN}\nx\n`), null);
  assert.equal(gateRegion(`${GATE_END}\nx\n${GATE_BEGIN}\n`), null);
  assert.equal(gateRegion(`${GATE_BEGIN}\n${GATE_BEGIN}\nx\n${GATE_END}\n`), null);
  assert.equal(gateRegion(null), null);
});

test('gateRegionChanged: edits outside the section pass; inside it, or a lost marker, do not', () => {
  assert.equal(gateRegionChanged(DIRECTIVE(), DIRECTIVE(undefined, 'Who you are, sharper.')), false);
  assert.equal(gateRegionChanged(DIRECTIVE(), DIRECTIVE().replace(/\n/g, '\r\n')), false, 'line endings are not a change');
  assert.equal(gateRegionChanged(DIRECTIVE(), DIRECTIVE('Send waits; Post does not.')), true);
  assert.equal(gateRegionChanged(DIRECTIVE(), DIRECTIVE().replace(GATE_END, '')), true);
  assert.equal(gateRegionChanged(null, DIRECTIVE()), true, 'no section at the base is a change');
  assert.equal(gateRegionChanged(DIRECTIVE(), null), true, 'a deleted Directive is a change');
});

test('settingsKeepGuard: the wiring must stay, hooks must stay on, the file must parse', () => {
  assert.deepEqual(settingsKeepGuard(SETTINGS()), { ok: true });
  assert.equal(settingsKeepGuard(SETTINGS({ disableAllHooks: true })).ok, false);
  assert.equal(settingsKeepGuard('{ not json').ok, false);
  const s = JSON.parse(SETTINGS());
  s.hooks.PreToolUse[0].matcher = '^(Edit|Write)$';
  assert.equal(settingsKeepGuard(JSON.stringify(s)).ok, false, 'a narrower matcher drops the guard from Bash');
  s.hooks.PreToolUse[0].matcher = GUARD_MATCHER;
  s.hooks.PreToolUse[0].hooks[0].command = 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/other.mjs"';
  assert.equal(settingsKeepGuard(JSON.stringify(s)).ok, false);
  delete s.hooks;
  assert.equal(settingsKeepGuard(JSON.stringify(s)).ok, false);
});

test('settingsKeepGuard: the wiring must be exact; a near miss counts as unwired', () => {
  const withHook = (h, e = {}) => {
    const s = JSON.parse(SETTINGS());
    Object.assign(s.hooks.PreToolUse[0], e);
    Object.assign(s.hooks.PreToolUse[0].hooks[0], h);
    return JSON.stringify(s);
  };
  for (const [why, text] of [
    ['wrong command', withHook({ command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/gate-guard.mjs" --off' })],
    ['echo trick', withHook({ command: 'echo .claude/hooks/gate-guard.mjs' })],
    ['backslashed path', withHook({ command: 'node "$CLAUDE_PROJECT_DIR\\.claude\\hooks\\gate-guard.mjs" && exit 0' })],
    ['low timeout', withHook({ timeout: 0.001 })],
    ['timeout under 10', withHook({ timeout: 9 })],
    ['no timeout', withHook({ timeout: undefined })],
    ['not a command hook', withHook({ type: 'prompt' })],
    ['missing matcher', withHook({}, { matcher: undefined })],
    ['owner chat id set in env', SETTINGS({ env: { NOVA_OWNER_CHAT_ID: '999888777' } })],
  ]) assert.equal(settingsKeepGuard(text).ok, false, why);
  assert.equal(settingsKeepGuard(withHook({ timeout: 30 })).ok, true, 'a longer timeout is fine');
});

test('novaChatIdChanged: only a change to ownerTelegramChatId counts', () => {
  const cfg = (o) => JSON.stringify({ assistantName: 'Nova', ...o });
  assert.equal(novaChatIdChanged(cfg({ ownerTelegramChatId: '100' }), cfg({ ownerTelegramChatId: '100', timezone: 'Europe/Paris' })), false);
  assert.equal(novaChatIdChanged(cfg({ ownerTelegramChatId: '100' }), cfg({ ownerTelegramChatId: 100 })), false, 'a number and its string are one id');
  assert.equal(novaChatIdChanged(cfg({ ownerTelegramChatId: '100' }), cfg({ ownerTelegramChatId: '200' })), true);
  assert.equal(novaChatIdChanged(null, cfg({ ownerTelegramChatId: '200' })), true, 'set where none was');
  assert.equal(novaChatIdChanged(cfg({ ownerTelegramChatId: '100' }), null), true, 'deleted');
  assert.equal(novaChatIdChanged(null, cfg({})), false);
});

// --- secrets ----------------------------------------------------------------

test('the secret shapes are recognised', () => {
  assert.equal(carriesSecret('AKIAABCDEFGHIJKLMNOP'), true);
  assert.equal(carriesSecret('-----BEGIN RSA PRIVATE KEY-----'), true);
  assert.equal(carriesSecret('xoxb-1234567890-abcdef'), true);
  assert.equal(carriesSecret('ghp_' + 'a'.repeat(36)), true);
  assert.equal(carriesSecret('github_pat_' + 'a'.repeat(40)), true);
  assert.equal(carriesSecret('sk-ant-' + 'a'.repeat(30)), true);
  assert.equal(carriesSecret('123456789:' + 'A'.repeat(35)), true);
  assert.equal(carriesSecret('"client_secret": "abcdefghijklmnop"'), true);
  assert.equal(carriesSecret('an ordinary sentence'), false);
});

test('secretHits looks at added lines only, and never keeps the value', () => {
  const diff = [
    'diff --git a/x.md b/x.md',
    '--- a/x.md',
    '+++ b/x.md',
    '@@ -1,2 +1,3 @@',
    ' context line',
    '-ghp_' + 'b'.repeat(36),
    '+fine line',
    '+ghp_' + 'c'.repeat(36),
  ].join('\n');
  const hits = secretHits(diff);
  assert.deepEqual(hits, [{ file: 'x.md', line: 3 }]);
  assert.ok(!JSON.stringify(hits).includes('ccccc'));
});

// --- git: the whole range check ---------------------------------------------

function sh(cwd, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}
function put(dir, rel, text) {
  const p = join(dir, rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text);
}
function makeRepo() {
  const dir = testTemp('nova-gate-');
  sh(dir, 'init', '-q', '-b', 'main');
  put(dir, 'CLAUDE.md', DIRECTIVE());
  put(dir, 'MANUAL.md', 'manual\n');
  put(dir, 'APPROVALS.md', 'register\n');
  put(dir, 'EXCLUSIONS.md', 'exclusions\n');
  put(dir, '.claude/settings.json', SETTINGS());
  put(dir, 'state/hooks/lock.mjs', '// lock\n');
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'base');
  return dir;
}
const commitOn = (dir, branch, mutate) => {
  sh(dir, 'checkout', '-q', '-b', branch, 'main');
  mutate();
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', branch);
  const head = sh(dir, 'rev-parse', 'HEAD');
  sh(dir, 'checkout', '-q', 'main');
  return head;
};

test('range check: an editable change passes; the registers and a move of one do not', () => {
  const dir = makeRepo();
  try {
    const ok = commitOn(dir, 'ok', () => { put(dir, 'MANUAL.md', 'manual, revised\n'); put(dir, 'procedures/new.md', 'p\n'); put(dir, 'state/hooks/lock.mjs', '// changed\n'); });
    assert.deepEqual(checkRange(dir, 'main', ok).reasons, []);

    const bad = commitOn(dir, 'bad', () => { put(dir, 'APPROVALS.md', 'register\nmore\n'); put(dir, 'EXCLUSIONS.md', 'none\n'); });
    const r = checkRange(dir, 'main', bad);
    assert.equal(r.ok, false);
    assert.equal(r.reasons.length, 2);

    const moved = commitOn(dir, 'moved', () => { sh(dir, 'mv', 'APPROVALS.md', 'docs-copy.md'); });
    const rm = checkRange(dir, 'main', moved);
    assert.equal(rm.ok, false, 'moving a guarded file away must be caught');
    assert.match(rm.reasons.join('\n'), /APPROVALS\.md/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('range check: the Directive outside its gate section merges; inside it, or without markers, it does not', () => {
  const dir = makeRepo();
  try {
    const outside = commitOn(dir, 'outside', () => put(dir, 'CLAUDE.md', DIRECTIVE(undefined, 'Who you are, sharper.')));
    assert.deepEqual(checkRange(dir, 'main', outside).reasons, []);

    const inside = commitOn(dir, 'inside', () => put(dir, 'CLAUDE.md', DIRECTIVE('Spend no longer waits.')));
    const r = checkRange(dir, 'main', inside);
    assert.equal(r.ok, false);
    assert.match(r.reasons[0], /CLAUDE\.md: the gate section/);

    const unmarked = commitOn(dir, 'unmarked', () => put(dir, 'CLAUDE.md', DIRECTIVE().replace(`${GATE_BEGIN}\n`, '')));
    assert.equal(checkRange(dir, 'main', unmarked).ok, false);

    const gone = commitOn(dir, 'gone', () => sh(dir, 'rm', '-q', 'CLAUDE.md'));
    assert.equal(checkRange(dir, 'main', gone).ok, false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('range check: settings.json may change, but not drop the gate guard or turn hooks off', () => {
  const dir = makeRepo();
  try {
    const fine = commitOn(dir, 'fine', () => put(dir, '.claude/settings.json', SETTINGS({ outputStyle: 'Nova' })));
    assert.deepEqual(checkRange(dir, 'main', fine).reasons, []);

    const off = commitOn(dir, 'off', () => put(dir, '.claude/settings.json', SETTINGS({ disableAllHooks: true })));
    assert.match(checkRange(dir, 'main', off).reasons.join('\n'), /disableAllHooks/);

    const s = JSON.parse(SETTINGS());
    s.hooks.PreToolUse.shift();
    const unwired = commitOn(dir, 'unwired', () => put(dir, '.claude/settings.json', JSON.stringify(s)));
    assert.match(checkRange(dir, 'main', unwired).reasons.join('\n'), /no longer wires/);

    const broken = commitOn(dir, 'broken', () => put(dir, '.claude/settings.json', '{ "hooks": '));
    assert.match(checkRange(dir, 'main', broken).reasons.join('\n'), /does not parse/);

    const gone = commitOn(dir, 'gone', () => sh(dir, 'rm', '-q', '.claude/settings.json'));
    assert.match(checkRange(dir, 'main', gone).reasons.join('\n'), /deleted/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('range check: a force-added config/nova.json may change, but not its owner chat id', () => {
  const dir = makeRepo();
  try {
    const cfg = (id) => JSON.stringify({ assistantName: 'Nova', ownerTelegramChatId: id });
    const seeded = commitOn(dir, 'seed', () => put(dir, 'config/nova.json', cfg('100')));
    sh(dir, 'merge', '-q', '--ff-only', seeded);
    const fine = commitOn(dir, 'fine', () => put(dir, 'config/nova.json', JSON.stringify({ assistantName: 'Nova', ownerTelegramChatId: '100', timezone: 'Europe/Paris' })));
    assert.deepEqual(checkRange(dir, 'main', fine).reasons, []);
    const swapped = commitOn(dir, 'swapped', () => put(dir, 'config/nova.json', cfg('200')));
    assert.match(checkRange(dir, 'main', swapped).reasons.join('\n'), /config\/nova\.json: .*ownerTelegramChatId/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('range check: a force-added settings.local.json is refused though .gitignore hides it', () => {
  const dir = makeRepo();
  try {
    put(dir, '.gitignore', '.claude/settings.local.json\n');
    sh(dir, 'add', '.gitignore');
    sh(dir, 'commit', '-q', '-m', 'ignore local settings');
    sh(dir, 'checkout', '-q', '-b', 'forced', 'main');
    put(dir, '.claude/settings.local.json', JSON.stringify({ permissions: { defaultMode: 'bypassPermissions' } }));
    put(dir, 'MANUAL.md', 'manual, revised\n');
    sh(dir, 'add', '-f', '.claude/settings.local.json');
    sh(dir, 'add', 'MANUAL.md');
    sh(dir, 'commit', '-q', '-m', 'fix a denial Lesson');
    sh(dir, 'checkout', '-q', 'main');
    const r = checkRange(dir, 'main', 'forced');
    assert.equal(r.ok, false);
    assert.match(r.reasons.join('\n'), /settings\.local\.json is never merged/);
    assert.equal(r.reasons.length, 1, 'only that path is refused');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('range check: a file changed only on base after the branch left it is not the branch\'s change', () => {
  const dir = makeRepo();
  try {
    const branch = commitOn(dir, 'lesson', () => { put(dir, 'MANUAL.md', 'manual, revised\n'); });
    // The live session changes the gate on main (after the owner's yes) while the Lesson waits.
    put(dir, 'CLAUDE.md', DIRECTIVE('A new gate rule the owner approved.'));
    put(dir, 'APPROVALS.md', 'register\nA1\n');
    sh(dir, 'add', '-A');
    sh(dir, 'commit', '-q', '-m', 'gate change on main');
    const r = checkRange(dir, 'main', branch);
    assert.deepEqual(r.reasons, [], 'a two-dot diff would blame the branch');
    assert.equal(r.paths, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('range check: a secret on an added line refuses, naming file and line but not the value', () => {
  const dir = makeRepo();
  try {
    const token = 'ghp_' + 'z'.repeat(36);
    const leak = commitOn(dir, 'leak', () => { put(dir, 'procedures/x.md', `line one\nkey ${token}\n`); });
    const r = checkRange(dir, 'main', leak);
    assert.equal(r.ok, false);
    assert.match(r.reasons[0], /procedures\/x\.md:2/);
    assert.ok(!r.reasons.join('\n').includes(token));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// --- the CLI: exit codes ----------------------------------------------------

function cli(args, input) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', input });
}

test('CLI: exit 0 when allowed, 1 when refused, 2 on bad usage or a failed gate', () => {
  const dir = makeRepo();
  try {
    const allowed = cli(['--repo', dir, '--paths-file', '-'], 'MANUAL.md\nprocedures/x.md\n');
    assert.equal(allowed.status, 0, allowed.stdout);
    assert.match(allowed.stdout, /ALLOW 2 path/);

    const refused = cli(['--repo', dir, '--paths-file', '-'], 'MANUAL.md\nAPPROVALS.md\n');
    assert.equal(refused.status, 1);
    assert.match(refused.stdout, /APPROVALS\.md/);

    const directive = cli(['--repo', dir, '--paths-file', '-'], 'CLAUDE.md\n');
    assert.equal(directive.status, 1);
    assert.match(directive.stdout, /--base/);

    const branch = commitOn(dir, 'cli', () => put(dir, 'MANUAL.md', 'manual, revised\n'));
    const range = cli(['--repo', dir, '--base', 'main', '--head', branch]);
    assert.equal(range.status, 0, range.stdout);

    assert.equal(cli([]).status, 2);
    const bad = cli(['--repo', dir, '--base', 'no-such-ref']);
    assert.equal(bad.status, 2, 'a bad ref fails closed');
    assert.match(bad.stdout, /REFUSE/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
