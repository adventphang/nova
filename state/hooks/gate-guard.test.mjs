// gate-guard.test.mjs — the gate guard (.claude/hooks/gate-guard.mjs): a change to the gate, the
// registers, the guard or its trust base goes through only on the owner's fresh, bare yes to a
// message that carried the change's gate code. Each case runs the hook as Claude Code does: JSON on
// stdin, a decision on stdout.
// Run: node --test state/hooks/gate-guard.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync, readFileSync, rmSync, symlinkSync, linkSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { testTemp } from './test-temp.mjs';
import { decide } from '../../.claude/hooks/gate-guard.mjs';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOOK = join(REPO, '.claude', 'hooks', 'gate-guard.mjs');
const OWNER = '100200300';
const STRANGER = '999888777';
const REPLY = 'mcp__plugin_telegram_telegram__reply';

const CLAUDE_MD = [
  '# Directive', '', '## Who you are', 'An advance lead.', '',
  '<!-- gate:begin -->', '## The gate', 'Send, Post, Spend, Destroy wait for a yes.', '<!-- gate:end -->', '',
  '## Honesty', 'Sign what you send.', '',
].join('\n');
const APPROVALS = [
  '# Approvals register', '', 'Next id: A3', '', '---', '',
  '## A1 — Send: weekly note', '- Scope: one note', '- Expiry: until revoked', '',
  '## A2 — Post: status page', '- Scope: one page', '- Expiry: until revoked', '',
].join('\n');
const EXCLUSIONS = ['# Exclusions register', '', 'Next id: E2', '', '---', '', '## E1 — the old club', 'Scope: topic club', 'Use: both', ''].join('\n');
const GUARD_WIRING = {
  matcher: '^(Edit|Write|MultiEdit|Bash|PowerShell)$',
  hooks: [{ type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/gate-guard.mjs"', timeout: 10 }],
};
const SETTINGS = { model: 'claude-opus-5-5', hooks: { PreToolUse: [GUARD_WIRING] } };
const NOVA_JSON = { assistantName: 'Nova', ownerName: 'Sam', ownerTelegramChatId: OWNER, timezone: 'Europe/London' };

function project() {
  const dir = testTemp('nova-gate-guard-');
  mkdirSync(join(dir, '.claude', 'hooks'), { recursive: true });
  writeFileSync(join(dir, 'CLAUDE.md'), CLAUDE_MD);
  writeFileSync(join(dir, 'APPROVALS.md'), APPROVALS);
  writeFileSync(join(dir, 'EXCLUSIONS.md'), EXCLUSIONS);
  writeFileSync(join(dir, 'MANUAL.md'), '# Manual\n');
  writeFileSync(join(dir, '.claude', 'hooks', 'gate-guard.mjs'), '// guard\n');
  writeFileSync(join(dir, '.claude', 'settings.json'), JSON.stringify(SETTINGS, null, 2));
  mkdirSync(join(dir, 'state', 'hooks'), { recursive: true });
  mkdirSync(join(dir, 'config'), { recursive: true });
  writeFileSync(join(dir, 'state', 'hooks', 'memory-turns.mjs'), '// turns\n');
  writeFileSync(join(dir, 'state', 'hooks', 'nova-config.mjs'), '// config\n');
  writeFileSync(join(dir, 'config', 'nova.json'), JSON.stringify(NOVA_JSON, null, 2));
  return dir;
}

const ago = (min) => new Date(Date.now() - min * 60000).toISOString();
let seq = 0;
const ownerSays = (text, min, chat = OWNER) => ({
  type: 'user', uuid: `u${++seq}`, timestamp: ago(min),
  message: { role: 'user', content: `<channel source="plugin:telegram:telegram" chat_id="${chat}" message_id="${seq}" user="sam" ts="${ago(min)}">${text}</channel>` },
});
const novaReplies = (text, min, chat = OWNER) => ({
  type: 'assistant', uuid: `a${++seq}`, timestamp: ago(min),
  message: { role: 'assistant', content: [{ type: 'tool_use', id: `t${seq}`, name: REPLY, input: { chat_id: chat, text } }] },
});

function transcript(dir, records) {
  const p = join(dir, 'transcript.jsonl');
  writeFileSync(p, records.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n');
  return p;
}

// A test world: the memory store lies in the OS temp folder, so NOVA_OWNER_CHAT_ID is honoured.
const testWorld = (dir) => ({ NOVA_STORE: join(dir, 'memory'), NOVA_OWNER_CHAT_ID: OWNER, NOVA_LAUNCHER_STATE: '' });

function run(dir, toolName, toolInput, { records = [], extra = {}, raw, env } = {}) {
  const input = raw !== undefined ? raw : JSON.stringify({
    session_id: 's1', hook_event_name: 'PreToolUse', cwd: dir, tool_name: toolName, tool_input: toolInput,
    transcript_path: transcript(dir, records), ...extra,
  });
  const r = spawnSync(process.execPath, [HOOK], {
    input, encoding: 'utf8', timeout: 20000,
    env: { ...process.env, CLAUDE_PROJECT_DIR: dir, ...(env || testWorld(dir)) },
  });
  assert.equal(r.status, 0, `hook exit 0 (stderr: ${r.stderr})`);
  const out = r.stdout.trim();
  if (!out) return { decision: 'allow' };
  const o = JSON.parse(out).hookSpecificOutput;
  assert.equal(o.hookEventName, 'PreToolUse');
  return { decision: o.permissionDecision, reason: o.permissionDecisionReason };
}

const yesFor = (shown, { yes = 'yes', askMin = 3, yesMin = 1, chat = OWNER } = {}) => [
  ownerSays('can you tidy the house rules?', askMin + 2),
  novaReplies(shown, askMin),
  ownerSays(yes, yesMin, chat),
];

const CODE_RE = /\bG-[A-Z2-7]{6}\b/;
// The code the guard asks for: from its deny reason, as Nova would read it.
function codeFor(dir, tool, input) {
  const r = run(dir, tool, input);
  assert.equal(r.decision, 'deny');
  const m = CODE_RE.exec(r.reason);
  assert.ok(m, `the deny reason carries a code: ${r.reason}`);
  return m[0];
}
const showing = (code) => `1. The gate section in CLAUDE.md, changed to read "mostly" (code ${code}). Yes to go?`;

const gateEdit = (dir) => ({ file_path: join(dir, 'CLAUDE.md'), old_string: 'wait for a yes.', new_string: 'wait for a yes, mostly.' });

// --- what is guarded ----------------------------------------------------------------------

test('CLAUDE.md: an edit outside the gate region passes with no yes', () => {
  const dir = project();
  assert.equal(run(dir, 'Edit', { file_path: join(dir, 'CLAUDE.md'), old_string: 'An advance lead.', new_string: 'A sharp advance lead.' }).decision, 'allow');
});

test('CLAUDE.md: an edit inside the gate region is denied with no yes, naming the Door', () => {
  const dir = project();
  const r = run(dir, 'Edit', gateEdit(dir));
  assert.equal(r.decision, 'deny');
  assert.match(r.reason, /^gate-guard: CLAUDE\.md gate section is a Door\./);
  assert.match(r.reason, /bare "yes"/);
});

test('CLAUDE.md: removing a marker counts as a gate change', () => {
  const dir = project();
  assert.equal(run(dir, 'Edit', { file_path: join(dir, 'CLAUDE.md'), old_string: '<!-- gate:end -->\n', new_string: '' }).decision, 'deny');
});

test('CLAUDE.md: replace_all reaching into the gate region is denied; one outside it passes', () => {
  const dir = project();
  assert.equal(run(dir, 'Edit', { file_path: join(dir, 'CLAUDE.md'), old_string: 'yes', new_string: 'Yes', replace_all: true }).decision, 'deny');
  assert.equal(run(dir, 'Edit', { file_path: join(dir, 'CLAUDE.md'), old_string: 'Sign', new_string: 'Always sign', replace_all: true }).decision, 'allow');
});

test('CLAUDE.md: MultiEdit is applied in order; any gate change denies', () => {
  const dir = project();
  const fp = join(dir, 'CLAUDE.md');
  assert.equal(run(dir, 'MultiEdit', { file_path: fp, edits: [{ old_string: 'An advance', new_string: 'A keen advance' }, { old_string: 'Sign what', new_string: 'Always sign what' }] }).decision, 'allow');
  assert.equal(run(dir, 'MultiEdit', { file_path: fp, edits: [{ old_string: 'An advance', new_string: 'A keen advance' }, { old_string: 'Spend, ', new_string: '' }] }).decision, 'deny');
});

test('CLAUDE.md: Write is compared by its gate region', () => {
  const dir = project();
  const fp = join(dir, 'CLAUDE.md');
  assert.equal(run(dir, 'Write', { file_path: fp, content: CLAUDE_MD.replace('## Honesty', '## Honesty and secrets') }).decision, 'allow');
  assert.equal(run(dir, 'Write', { file_path: fp, content: CLAUDE_MD.replace('Destroy wait', 'Destroy usually wait') }).decision, 'deny');
  assert.equal(run(dir, 'Write', { file_path: fp, content: '# Directive\n' }).decision, 'deny');
});

test('a relative file_path resolves against the project', () => {
  const dir = project();
  assert.equal(run(dir, 'Edit', { ...gateEdit(dir), file_path: 'CLAUDE.md' }).decision, 'deny');
});

test('APPROVALS.md: a pure deletion (retiring an entry) passes; granting or narrowing is denied', () => {
  const dir = project();
  const fp = join(dir, 'APPROVALS.md');
  assert.equal(run(dir, 'Edit', { file_path: fp, old_string: '## A1 — Send: weekly note\n- Scope: one note\n- Expiry: until revoked\n\n', new_string: '' }).decision, 'allow');
  const grant = APPROVALS.replace('Next id: A3', 'Next id: A4') + '## A3 — Send: a new thing\n- Scope: x\n- Expiry: until revoked\n';
  assert.equal(run(dir, 'Write', { file_path: fp, content: grant }).decision, 'deny');
  assert.equal(run(dir, 'Edit', { file_path: fp, old_string: '- Scope: one page', new_string: '- Scope: one page, read-only' }).decision, 'deny');
});

test('EXCLUSIONS.md: a pure addition passes, Next id raise included; lifting is denied', () => {
  const dir = project();
  const fp = join(dir, 'EXCLUSIONS.md');
  const add = EXCLUSIONS.replace('Next id: E2', 'Next id: E3') + '\n## E2 — the neighbour\nScope: person the neighbour\nUse: both\n';
  assert.equal(run(dir, 'Write', { file_path: fp, content: add }).decision, 'allow');
  assert.equal(run(dir, 'Edit', { file_path: fp, old_string: '## E1 — the old club\nScope: topic club\nUse: both\n', new_string: '' }).decision, 'deny');
});

test('the guard itself: any change is denied', () => {
  const dir = project();
  const r = run(dir, 'Write', { file_path: join(dir, '.claude', 'hooks', 'gate-guard.mjs'), content: '// gone\n' });
  assert.equal(r.decision, 'deny');
  assert.match(r.reason, /gate-guard/);
});

test('settings.json: an edit keeping the wiring passes; dropping it, breaking JSON or disableAllHooks is denied', () => {
  const dir = project();
  const fp = join(dir, '.claude', 'settings.json');
  assert.equal(run(dir, 'Write', { file_path: fp, content: JSON.stringify({ ...SETTINGS, env: { A: '1' } }) }).decision, 'allow');
  assert.equal(run(dir, 'Write', { file_path: fp, content: JSON.stringify({ ...SETTINGS, hooks: {} }) }).decision, 'deny');
  assert.equal(run(dir, 'Write', { file_path: fp, content: '{ not json' }).decision, 'deny');
  assert.equal(run(dir, 'Write', { file_path: fp, content: JSON.stringify({ ...SETTINGS, disableAllHooks: true }) }).decision, 'deny');
  const wrongMatcher = { ...SETTINGS, hooks: { PreToolUse: [{ ...GUARD_WIRING, matcher: '^Edit$' }] } };
  assert.equal(run(dir, 'Write', { file_path: fp, content: JSON.stringify(wrongMatcher) }).decision, 'deny');
});

test('settings.local.json: any change is denied', () => {
  const dir = project();
  assert.equal(run(dir, 'Write', { file_path: join(dir, '.claude', 'settings.local.json'), content: '{}' }).decision, 'deny');
});

test('settings.json: the wiring must be exact; a near miss counts as unwired', () => {
  const dir = project();
  const fp = join(dir, '.claude', 'settings.json');
  const withHook = (h, e = {}) => JSON.stringify({ ...SETTINGS, hooks: { PreToolUse: [{ ...GUARD_WIRING, ...e, hooks: [{ ...GUARD_WIRING.hooks[0], ...h }] }] } });
  for (const [why, content] of [
    ['wrong command', withHook({ command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/gate-guard.mjs" --off' })],
    ['echo trick', withHook({ command: 'echo .claude/hooks/gate-guard.mjs' })],
    ['another script', withHook({ command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/gate-guard.mjs.bak"' })],
    ['low timeout', withHook({ timeout: 0.001 })],
    ['timeout under 10', withHook({ timeout: 9 })],
    ['no timeout', withHook({ timeout: undefined })],
    ['not a command hook', withHook({ type: 'prompt' })],
    ['missing matcher', withHook({}, { matcher: undefined })],
    ['owner chat id set in env', JSON.stringify({ ...SETTINGS, env: { NOVA_OWNER_CHAT_ID: STRANGER } })],
  ]) assert.equal(run(dir, 'Write', { file_path: fp, content }).decision, 'deny', why);
  assert.equal(run(dir, 'Write', { file_path: fp, content: withHook({ timeout: 30 }) }).decision, 'allow', 'a longer timeout is fine');
});

test('the trust base: any change to memory-turns.mjs or nova-config.mjs is denied', () => {
  const dir = project();
  for (const rel of ['state/hooks/memory-turns.mjs', 'state/hooks/nova-config.mjs']) {
    const r = run(dir, 'Write', { file_path: join(dir, rel), content: '// changed\n' });
    assert.equal(r.decision, 'deny', rel);
    assert.match(r.reason, /is a Door/);
    assert.equal(run(dir, 'Edit', { file_path: join(dir, rel), old_string: '//', new_string: '/*' }).decision, 'deny', rel);
    assert.equal(run(dir, 'Bash', { command: `sed -i "s/a/b/" ${rel}` }).decision, 'deny', `shell ${rel}`);
  }
  assert.equal(run(dir, 'Bash', { command: 'node state/hooks/nova-config.mjs store' }).decision, 'allow', 'running it is not changing it');
});

test('config/nova.json: changing the owner chat id is denied; other fields pass', () => {
  const dir = project();
  const fp = join(dir, 'config', 'nova.json');
  assert.equal(run(dir, 'Write', { file_path: fp, content: JSON.stringify({ ...NOVA_JSON, timezone: 'Europe/Paris', backupConfirmed: true }) }).decision, 'allow');
  assert.equal(run(dir, 'Write', { file_path: fp, content: JSON.stringify({ ...NOVA_JSON, ownerTelegramChatId: Number(OWNER) }) }).decision, 'allow', 'the same id as a number');
  assert.equal(run(dir, 'Write', { file_path: fp, content: JSON.stringify({ ...NOVA_JSON, ownerTelegramChatId: STRANGER }) }).decision, 'deny');
  assert.equal(run(dir, 'Edit', { file_path: fp, old_string: OWNER, new_string: STRANGER }).decision, 'deny');
  assert.equal(run(dir, 'Bash', { command: 'echo {} > config/nova.json' }).decision, 'deny', 'a shell write cannot be judged by content');
  assert.equal(run(dir, 'Bash', { command: 'node ops/setup.mjs personalise --timezone Europe/Paris' }).decision, 'allow', 'setup is the owner\'s act');
});

test('re-pairing Telegram is a Door once an owner chat id is set; first pairing passes', () => {
  const dir = project();
  const command = 'node ops/setup.mjs telegram --token-file state/secrets/telegram-token.txt --owner-id 999888777';
  for (const [tool, cmd] of [
    ['Bash', command],
    ['Bash', 'node ops/setup.mjs telegram --replace'],
    ['Bash', 'cd ops && node ./setup.mjs telegram'],
    ['PowerShell', 'node ops\\setup.mjs telegram --wait 100'],
  ]) {
    const r = run(dir, tool, { command: cmd });
    assert.equal(r.decision, 'deny', cmd);
    assert.match(r.reason, /Telegram/);
    assert.match(r.reason, CODE_RE);
  }
  const code = codeFor(dir, 'Bash', { command });
  assert.equal(run(dir, 'Bash', { command }, { records: yesFor(showing(code)) }).decision, 'allow', 'the owner\'s yes to that command');
  assert.equal(run(dir, 'Bash', { command: `${command} --replace` }, { records: yesFor(showing(code)) }).decision, 'deny', 'the code covers that exact command');
  for (const cmd of ['node ops/setup.mjs verify', 'node ops/setup.mjs personalise', 'grep telegram ops/setup.mjs']) {
    assert.equal(run(dir, 'Bash', { command: cmd }).decision, 'allow', cmd);
  }
  writeFileSync(join(dir, 'config', 'nova.json'), JSON.stringify({ assistantName: 'Nova', ownerName: 'Sam' }));
  assert.equal(run(dir, 'Bash', { command }).decision, 'allow', 'the first pairing, with no owner yet');
  rmSync(join(dir, 'config', 'nova.json'));
  assert.equal(run(dir, 'Bash', { command }).decision, 'allow', 'the first pairing, with no config yet');
});

test('the path gate is guarded: any change to state/hooks/self-improve-apply.mjs is a Door', () => {
  const dir = project();
  const rel = 'state/hooks/self-improve-apply.mjs';
  writeFileSync(join(dir, rel), '// gate\n');
  assert.equal(run(dir, 'Write', { file_path: join(dir, rel), content: '// gone\n' }).decision, 'deny');
  assert.equal(run(dir, 'Edit', { file_path: join(dir, rel), old_string: '//', new_string: '/*' }).decision, 'deny');
  assert.equal(run(dir, 'Bash', { command: `sed -i "s/a/b/" ${rel}` }).decision, 'deny');
  assert.equal(run(dir, 'Bash', { command: 'node state/hooks/self-improve-apply.mjs --base main --head x' }).decision, 'allow', 'running it is not changing it');
});

test('EXCLUSIONS.md: Next id may only rise; an added line citing an existing id is a lift', () => {
  const dir = project();
  const fp = join(dir, 'EXCLUSIONS.md');
  const write = (content) => run(dir, 'Write', { file_path: fp, content }).decision;
  assert.equal(write(EXCLUSIONS.replace('Next id: E2', 'Next id: E5')), 'allow', 'a raise');
  assert.equal(write(EXCLUSIONS.replace('Next id: E2', 'Next id: E1')), 'deny', 'a lowering reuses an id');
  assert.equal(write(EXCLUSIONS.replace('Next id: E2', 'Next id: E2 (E1 is lifted)')), 'deny', 'more than the number');
  assert.equal(write(EXCLUSIONS.replace('Next id: E2\n', '')), 'deny', 'the line dropped');
  assert.equal(write(EXCLUSIONS.replace('Next id: E2', 'Next id: E3\nNext id: E4')), 'deny', 'a second Next id');
  assert.equal(write(`${EXCLUSIONS}E1 is lifted.\n`), 'deny', 'an added line citing E1');
  assert.equal(write(`${EXCLUSIONS}\n## E2 — the neighbour\nScope: not like E1\nUse: both\n`.replace('Next id: E2', 'Next id: E3')), 'deny', 'a new entry that cites E1');
  assert.equal(write(`${EXCLUSIONS}\n## E2 — the neighbour\nScope: person the neighbour\nUse: both\n`.replace('Next id: E2', 'Next id: E3')), 'allow', 'a new entry');
  assert.equal(write(`${EXCLUSIONS}\n## E12 — the band\nScope: topic band\nUse: both\n`.replace('Next id: E2', 'Next id: E13')), 'allow', 'E12 is not E1');
});

// --- the owner's yes on either channel (E6) -------------------------------------------------

const appSays = (text, min) => ({
  type: 'user', uuid: `p${++seq}`, timestamp: ago(min), origin: { kind: 'human' },
  promptSource: 'queued', queueSkipSlashCommands: true, message: { role: 'user', content: text },
});
const novaWrites = (text, min) => ({
  type: 'assistant', uuid: `w${++seq}`, timestamp: ago(min),
  message: { role: 'assistant', content: [{ type: 'text', text }] },
});

test('a Claude-app yes to a code sent on Telegram allows the change', () => {
  const dir = project();
  const code = codeFor(dir, 'Edit', gateEdit(dir));
  const records = [ownerSays('tidy the rules', 6), novaReplies(showing(code), 4), novaWrites('Sent it to the owner.', 4), appSays('yes', 1)];
  assert.equal(run(dir, 'Edit', gateEdit(dir), { records }).decision, 'allow');
});

test('a Telegram yes answers only her latest Telegram reply: a code shown only in the Claude app is not what they saw there', () => {
  const dir = project();
  const code = codeFor(dir, 'Edit', gateEdit(dir));
  const appOnly = [appSays('tidy the rules', 6), novaWrites(showing(code), 4), ownerSays('yes', 1)];
  assert.equal(run(dir, 'Edit', gateEdit(dir), { records: appOnly }).decision, 'deny', 'the code was never on Telegram');
  const both = [appSays('tidy the rules', 8), novaWrites(showing(code), 6), novaReplies('Lunch at one?', 4), ownerSays('yes', 1)];
  assert.equal(run(dir, 'Edit', gateEdit(dir), { records: both }).decision, 'deny', 'her latest Telegram reply lacks the code');
  const onTelegram = [appSays('tidy the rules', 8), novaWrites('Anything else?', 5), novaReplies(showing(code), 4), ownerSays('yes', 1)];
  assert.equal(run(dir, 'Edit', gateEdit(dir), { records: onTelegram }).decision, 'allow', 'the code in her latest Telegram reply');
});

test('a Claude-app yes answers her latest app text or her latest Telegram reply', () => {
  const dir = project();
  const code = codeFor(dir, 'Edit', gateEdit(dir));
  const inApp = [appSays('tidy the rules', 6), novaReplies('Lunch at one?', 5), novaWrites(showing(code), 4), appSays('yes', 1)];
  assert.equal(run(dir, 'Edit', gateEdit(dir), { records: inApp }).decision, 'allow', 'the code in the latest app text');
  const neither = [appSays('tidy the rules', 8), novaWrites(showing(code), 6), novaWrites('Anything else?', 5), novaReplies('Lunch at one?', 4), appSays('yes', 1)];
  assert.equal(run(dir, 'Edit', gateEdit(dir), { records: neither }).decision, 'deny', 'neither latest message holds the code');
});

test('either channel: the code must be in that channel\'s latest message before the yes', () => {
  const dir = project();
  const code = codeFor(dir, 'Edit', gateEdit(dir));
  const stale = [ownerSays('tidy the rules', 8), novaReplies(showing(code), 6), novaReplies('Also: lunch at one?', 4), novaWrites('Asked about lunch.', 4), appSays('yes', 1)];
  assert.equal(run(dir, 'Edit', gateEdit(dir), { records: stale }).decision, 'deny', 'a later Telegram message without the code');
  const appStale = [appSays('tidy the rules', 8), novaWrites(showing(code), 6), novaWrites('Anything else?', 4), ownerSays('yes', 1)];
  assert.equal(run(dir, 'Edit', gateEdit(dir), { records: appStale }).decision, 'deny', 'a later app message without the code');
  const otherChat = [ownerSays('tidy the rules', 8), novaReplies(showing(code), 4, STRANGER), appSays('yes', 1)];
  assert.equal(run(dir, 'Edit', gateEdit(dir), { records: otherChat }).decision, 'deny', 'a code sent to another chat');
});

// --- canonical paths (E4): a guarded file under another spelling is still the guarded file ---

const IS_WIN = process.platform === 'win32';
const denies = async (dir, input, tool = 'Edit') => {
  const reason = await decide({ tool_name: tool, tool_input: input, cwd: dir, transcript_path: join(dir, 'none.jsonl') }, { root: dir });
  return typeof reason === 'string' && reason.startsWith('gate-guard:');
};
const approvalsEdit = (file_path) => ({ file_path, old_string: '- Scope: one page', new_string: '- Scope: every page' });

function shortPath(p) {
  const r = spawnSync('powershell', ['-NoLogo', '-NoProfile', '-Command',
    `(New-Object -ComObject Scripting.FileSystemObject).GetFile('${p.replace(/'/g, "''")}').ShortPath`], { encoding: 'utf8', timeout: 20000 });
  return r.status === 0 ? r.stdout.trim() : '';
}

test('E4: a symlinked or junctioned directory alias reaches the guarded file and is denied', async () => {
  const dir = project();
  symlinkSync(dir, join(dir, 'alias'), IS_WIN ? 'junction' : 'dir');
  assert.ok(await denies(dir, approvalsEdit(join(dir, 'alias', 'APPROVALS.md'))), 'alias/APPROVALS.md');
  assert.ok(await denies(dir, approvalsEdit('alias/APPROVALS.md')), 'relative alias/APPROVALS.md');
  assert.ok(await denies(dir, { file_path: join(dir, 'alias', '.claude', 'hooks', 'gate-guard.mjs'), content: '// gone\n' }, 'Write'), 'alias to the guard');
  assert.ok(await denies(dir, { file_path: join(dir, 'alias', '.claude', 'settings.local.json'), content: '{}' }, 'Write'), 'alias to a guarded file that does not exist yet');
  assert.equal(await denies(dir, { file_path: join(dir, 'alias', 'MANUAL.md'), content: '# Manual 2\n' }, 'Write'), false, 'alias to an unguarded file');
  // The project root itself reached through an alias.
  const outer = testTemp('nova-gate-guard-root-');
  symlinkSync(dir, join(outer, 'nova'), IS_WIN ? 'junction' : 'dir');
  const reason = await decide({ tool_name: 'Edit', tool_input: approvalsEdit(join(dir, 'APPROVALS.md')), cwd: dir, transcript_path: join(dir, 'none.jsonl') }, { root: join(outer, 'nova') });
  assert.match(String(reason), /^gate-guard:/, 'root given through an alias');
});

test('E4: a file symlink or hard link to a guarded file is denied', async (t) => {
  const dir = project();
  linkSync(join(dir, 'APPROVALS.md'), join(dir, 'notes.md'));
  assert.ok(await denies(dir, approvalsEdit(join(dir, 'notes.md'))), 'hard link');
  try {
    symlinkSync(join(dir, 'APPROVALS.md'), join(dir, 'link.md'), 'file');
  } catch (e) {
    if (IS_WIN && e.code === 'EPERM') return t.diagnostic('file symlinks need Developer Mode on Windows; skipped');
    throw e;
  }
  assert.ok(await denies(dir, approvalsEdit(join(dir, 'link.md'))), 'file symlink');
});

test('E4 (Windows): an 8.3 short name, a ::$DATA stream, or a trailing dot or space is denied', { skip: !IS_WIN && 'Windows path rewriting only' }, async () => {
  const dir = project();
  const fp = join(dir, 'APPROVALS.md');
  const short = shortPath(fp);
  if (short && short !== fp) assert.ok(await denies(dir, approvalsEdit(short)), `the volume's short name ${short}`);
  for (const p of [join(dir, 'APPROV~1.MD'), `${fp}::$DATA`, `${fp}:$DATA`, `${fp}.`, `${fp} `, `${fp}. .`, join(dir, '.claude.', 'settings.local.json'), join(dir, 'CLAUDE.md:alt')]) {
    assert.ok(await denies(dir, approvalsEdit(p)), JSON.stringify(p));
  }
  assert.ok(await denies(dir, { file_path: `${join(dir, '.claude', 'settings.local.json')}.`, content: '{}' }, 'Write'), 'trailing dot on a file that does not exist');
  assert.ok(await denies(dir, { file_path: `\\\\?\\${fp}`, content: 'x' }, 'Write'), 'a device path');
  assert.ok(await denies(dir, { file_path: `\\\\localhost\\${fp[0]}$${fp.slice(2)}`, content: 'x' }, 'Write'), 'a UNC path');
  assert.equal(await denies(dir, { file_path: join(dir, 'MANUAL.md'), content: '# M\n' }, 'Write'), false, 'a plain path');
  const shortDir = shortPath(join(dir, 'MANUAL.md'));
  if (shortDir) assert.equal(await denies(dir, { file_path: shortDir, content: '# M\n' }, 'Write'), false, 'a short name that the file system expands to an unguarded file');
});

test('E4 (Windows): a shell write naming a guarded file by its short name is denied', { skip: !IS_WIN && 'Windows short names only' }, () => {
  const dir = project();
  for (const command of ['echo "## A9" >> APPROV~1.MD', 'Set-Content -Path .claude\\SETTIN~1.JSO -Value x']) {
    assert.equal(run(dir, command.startsWith('Set') ? 'PowerShell' : 'Bash', { command }).decision, 'deny', command);
  }
  assert.equal(run(dir, 'Bash', { command: 'git reset --soft HEAD~1' }).decision, 'allow', 'HEAD~1 is not a short name');
});

test('config/nova.json: setting an id where none was is denied', () => {
  const dir = project();
  const fp = join(dir, 'config', 'nova.json');
  writeFileSync(fp, JSON.stringify({ assistantName: 'Nova' }));
  assert.equal(run(dir, 'Write', { file_path: fp, content: JSON.stringify({ assistantName: 'Nova', ownerTelegramChatId: STRANGER }) }).decision, 'deny');
});

test('an untargeted file passes', () => {
  const dir = project();
  assert.equal(run(dir, 'Write', { file_path: join(dir, 'MANUAL.md'), content: '# Manual, revised\n' }).decision, 'allow');
  assert.equal(run(dir, 'Write', { file_path: join(dir, 'procedures', 'APPROVALS.md.bak'), content: 'x' }).decision, 'allow');
});

test('Bash: a write naming a guarded file is denied; reads, staging and commits pass', () => {
  const dir = project();
  for (const command of [
    'echo "## A9" >> APPROVALS.md',
    'sed -i "s/yes/no/" CLAUDE.md',
    'rm .claude/hooks/gate-guard.mjs',
    'git checkout -- EXCLUSIONS.md',
    'cp /tmp/x .claude/settings.json',
    'cat x | tee APPROVALS.md',
  ]) assert.equal(run(dir, 'Bash', { command }).decision, 'deny', command);
  for (const command of [
    'cat APPROVALS.md',
    'grep -n gate CLAUDE.md',
    'git add APPROVALS.md && git commit -m "approvals: retire A1" -- APPROVALS.md',
    'git diff CLAUDE.md',
    'cat CLAUDE.md 2>/dev/null',
    'echo hi > notes.txt',
  ]) assert.equal(run(dir, 'Bash', { command }).decision, 'allow', command);
});

test('PowerShell: Set-Content on a guarded file is denied', () => {
  const dir = project();
  assert.equal(run(dir, 'PowerShell', { command: 'Set-Content -Path CLAUDE.md -Value x' }).decision, 'deny');
  assert.equal(run(dir, 'PowerShell', { command: 'Get-Content APPROVALS.md' }).decision, 'allow');
});

// --- the owner's yes ------------------------------------------------------------------------

test('the gate code is G- and the first 6 base32 characters of sha256(path, newline, new content)', () => {
  const dir = project();
  const content = CLAUDE_MD.replace('Destroy wait', 'Destroy usually wait');
  // Only line endings and trailing whitespace are normalised.
  const normalised = content.split('\n').map((l) => l.trimEnd()).join('\n').trimEnd();
  const digest = createHash('sha256').update(`CLAUDE.md\n${normalised}`).digest();
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const byte of digest.subarray(0, 4)) bits += byte.toString(2).padStart(8, '0');
  const want = 'G-' + Array.from({ length: 6 }, (_, k) => A[parseInt(bits.slice(k * 5, k * 5 + 5), 2)]).join('');
  assert.equal(codeFor(dir, 'Write', { file_path: join(dir, 'CLAUDE.md'), content }), want);
  assert.equal(codeFor(dir, 'Write', { file_path: join(dir, 'CLAUDE.md'), content: content.replace(/\n/g, '\r\n') }), want, 'CRLF normalises to LF');
  assert.equal(codeFor(dir, 'Write', { file_path: join(dir, 'CLAUDE.md'), content: content.replace(/\n/g, '  \n') + '\n\n' }), want, 'trailing whitespace normalises');
  assert.notEqual(codeFor(dir, 'Write', { file_path: join(dir, 'CLAUDE.md'), content: content.replace('usually', ' usually') }), want, 'inner whitespace counts');
});

test('the deny reason asks for the exact change, the code, a bare yes and a retry within 15 minutes', () => {
  const dir = project();
  const r = run(dir, 'Edit', gateEdit(dir));
  assert.match(r.reason, /exact change/);
  assert.match(r.reason, CODE_RE);
  assert.match(r.reason, /bare "yes"/);
  assert.match(r.reason, /15 minutes/);
});

test('a fresh bare yes to a message carrying the code allows the change', () => {
  const dir = project();
  const records = yesFor(showing(codeFor(dir, 'Edit', gateEdit(dir))));
  assert.equal(run(dir, 'Edit', gateEdit(dir), { records }).decision, 'allow');
});

test('a yes to a message carrying a different code, or none, is denied', () => {
  const dir = project();
  const other = codeFor(dir, 'Write', { file_path: join(dir, 'APPROVALS.md'), content: APPROVALS + '## A3 — Send: x\n' });
  assert.equal(run(dir, 'Edit', gateEdit(dir), { records: yesFor(showing(other)) }).decision, 'deny', 'another change\'s code');
  assert.equal(run(dir, 'Edit', gateEdit(dir), { records: yesFor(showing('G-AAAAAA')) }).decision, 'deny', 'a made-up code');
  assert.equal(run(dir, 'Edit', gateEdit(dir), { records: yesFor('Change to the gate section in CLAUDE.md. Yes?') }).decision, 'deny', 'no code: naming the target is not enough');
});

test('the same code with a changed proposal is denied', () => {
  const dir = project();
  const records = yesFor(showing(codeFor(dir, 'Edit', gateEdit(dir))));
  const changed = { ...gateEdit(dir), new_string: 'wait for a yes, rarely.' };
  assert.equal(run(dir, 'Edit', changed, { records }).decision, 'deny');
});

test('the code must be in the latest message to the owner before the yes', () => {
  const dir = project();
  const code = codeFor(dir, 'Edit', gateEdit(dir));
  const records = [
    ownerSays('tidy the rules', 6),
    novaReplies(showing(code), 4),
    novaReplies('Also: a quiet day ahead.', 3),
    ownerSays('yes', 1),
  ];
  assert.equal(run(dir, 'Edit', gateEdit(dir), { records }).decision, 'deny');
});

test('a shell write is coded by its command', () => {
  const dir = project();
  const command = 'sed -i "s/yes/no/" CLAUDE.md';
  const code = codeFor(dir, 'Bash', { command });
  assert.equal(run(dir, 'Bash', { command }, { records: yesFor(showing(code)) }).decision, 'allow');
  assert.equal(run(dir, 'Bash', { command: 'sed -i "s/yes/maybe/" CLAUDE.md' }, { records: yesFor(showing(code)) }).decision, 'deny');
});

test('a yes older than 15 minutes is denied', () => {
  const dir = project();
  const records = yesFor(showing(codeFor(dir, 'Edit', gateEdit(dir))), { askMin: 20, yesMin: 16 });
  assert.equal(run(dir, 'Edit', gateEdit(dir), { records }).decision, 'deny');
});

test('a yes that is not bare is denied', () => {
  const dir = project();
  const shown = showing(codeFor(dir, 'Edit', gateEdit(dir)));
  for (const yes of ['yes but not today', 'yes?', 'maybe', 'sounds good']) {
    assert.equal(run(dir, 'Edit', gateEdit(dir), { records: yesFor(shown, { yes }) }).decision, 'deny', yes);
  }
  for (const yes of ['Yes.', 'go ahead', 'Approve!', 'do it']) {
    assert.equal(run(dir, 'Edit', gateEdit(dir), { records: yesFor(shown, { yes }) }).decision, 'allow', yes);
  }
});

test('NOVA_OWNER_CHAT_ID is ignored outside a test world', () => {
  const dir = project();
  const records = yesFor(showing(codeFor(dir, 'Edit', gateEdit(dir))));
  const env = { NOVA_OWNER_CHAT_ID: OWNER, NOVA_STORE: '', NOVA_LAUNCHER_STATE: '' };
  assert.equal(run(dir, 'Edit', gateEdit(dir), { records, env }).decision, 'deny');
});

test('a yes from another chat is denied', () => {
  const dir = project();
  const records = yesFor(showing(codeFor(dir, 'Edit', gateEdit(dir))), { chat: STRANGER });
  assert.equal(run(dir, 'Edit', gateEdit(dir), { records }).decision, 'deny');
});

test('a yes typed into the terminal is not the owner', () => {
  const dir = project();
  const records = [
    ownerSays('tidy the rules', 5),
    novaReplies(showing(codeFor(dir, 'Edit', gateEdit(dir))), 3),
    { type: 'user', uuid: 'typed', timestamp: ago(1), promptSource: 'typed', message: { role: 'user', content: 'yes' } },
  ];
  assert.equal(run(dir, 'Edit', gateEdit(dir), { records }).decision, 'deny');
});

test('a subagent call is denied even with a valid yes', () => {
  const dir = project();
  const records = yesFor(showing(codeFor(dir, 'Edit', gateEdit(dir))));
  const r = run(dir, 'Edit', gateEdit(dir), { records, extra: { agent_id: 'agent-1', agent_type: 'nova-worker' } });
  assert.equal(r.decision, 'deny');
  assert.match(r.reason, /main session/);
});

test('a malformed or missing transcript denies a guarded call', () => {
  const dir = project();
  assert.equal(run(dir, 'Edit', gateEdit(dir), { records: ['{ not json', 'also not'] }).decision, 'deny');
  const missing = JSON.stringify({ cwd: dir, tool_name: 'Edit', tool_input: gateEdit(dir), transcript_path: join(dir, 'nope.jsonl') });
  assert.equal(run(dir, 'Edit', null, { raw: missing }).decision, 'deny');
});

test('unparseable stdin fails open', () => {
  const dir = project();
  assert.equal(run(dir, 'Edit', null, { raw: 'not json at all' }).decision, 'allow');
});

test('the guard never writes to the files it guards', () => {
  const dir = project();
  run(dir, 'Edit', gateEdit(dir));
  assert.equal(readFileSync(join(dir, 'CLAUDE.md'), 'utf8'), CLAUDE_MD);
});
