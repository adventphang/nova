// setup.test.mjs: the bootstrap's helper CLI (ops/setup.mjs), run as its own process in a scratch copy of the repo
// (setup.mjs, platform.mjs and nova-config.mjs, with fixture files that carry placeholders), with HOME pointed at a
// temp folder; the Telegram state folder is the scratch repo's own state/telegram, and the Bot API is a local
// stand-in. Nothing here touches this checkout, the real ~/.claude or a real bot.
// Run: node --test state/hooks/setup.test.mjs   (or: node state/hooks/test-all.mjs)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { testTemp } from './test-temp.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
const OTHER_ZONE = ZONE === 'Pacific/Chatham' ? 'Pacific/Auckland' : 'Pacific/Chatham';
const TOKEN = '123456789:AAFakeFixtureTokenThatIsLongEnough_-xyz';
const slugOf = (dir) => dir.replace(/[^A-Za-z0-9]/g, '-');

// A scratch repo: the three modules setup needs, and a fixture of each kind of file that carries placeholders.
function world({ chatId = '555' } = {}) {
  const dir = testTemp('nova-setup-test-');
  const repo = join(dir, 'repo');
  const home = join(dir, 'home');
  const tg = join(repo, 'state', 'telegram');
  for (const d of ['ops', 'state/hooks', 'config', '.claude/agents', '.claude/commands', '.claude/hooks', 'procedures', 'docs']) mkdirSync(join(repo, d), { recursive: true });
  mkdirSync(home, { recursive: true });
  copyFileSync(join(ROOT, 'ops', 'setup.mjs'), join(repo, 'ops', 'setup.mjs'));
  copyFileSync(join(ROOT, 'ops', 'platform.mjs'), join(repo, 'ops', 'platform.mjs'));
  copyFileSync(join(ROOT, 'state', 'hooks', 'nova-config.mjs'), join(repo, 'state', 'hooks', 'nova-config.mjs'));
  const files = {
    'CLAUDE.md': '# {{ASSISTANT_NAME}}\n\nYou work for {{OWNER_NAME}}.\n\n@~/.claude/projects/{{PROJECT_SLUG}}/memory/MEMORY.md\n@~/.claude/projects/{{PROJECT_SLUG}}/memory/RULINGS.md\n',
    'MANUAL.md': 'Off-hours are {{OFF_HOURS_START}}-{{OFF_HOURS_END}} ({{TIMEZONE}}).\n',
    '.claude/agents/nova-worker.md': 'You serve {{ASSISTANT_NAME}}.\n',
    '.claude/commands/reboot.md': '# {{ASSISTANT_NAME}} session handover\n',
    'procedures/morning-briefing.md': 'Good morning, {{OWNER_NAME}}.\n',
    'crons.json': JSON.stringify({ jobs: [{ name: 'advance', enabled: true, cron: '28 8-21 * * *', prompt: '[nova-job:advance] For {{OWNER_NAME}}, from {{ASSISTANT_NAME}}.' }] }, null, 2),
    'README.md': 'Not a placeholder file: {{OWNER_NAME}} stays.\n',
    'config/nova.json': JSON.stringify({ _comment: 'fixture', assistantName: null, ownerName: null, ownerTelegramChatId: chatId, timezone: null, offHours: { start: '22:00', end: '07:30' } }, null, 2),
    '.claude/settings.json': JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: 'node "$CLAUDE_PROJECT_DIR/.claude/hooks/x.mjs"' }] }] } }),
    '.claude/hooks/x.mjs': '',
    'state/hooks/apply.mjs': "if (process.argv[2] === '--init') { console.log('apply: store initialised /fixture'); process.exit(0); } process.exit(3);\n",
  };
  for (const [rel, text] of Object.entries(files)) writeFileSync(join(repo, rel), text);
  // A TELEGRAM_STATE_DIR in the environment must not steer setup: it always writes her own folder in the repo.
  const env = { ...process.env, HOME: home, USERPROFILE: home, TELEGRAM_STATE_DIR: join(dir, 'elsewhere') };
  delete env.NOVA_OWNER_CHAT_ID;
  delete env.CLAUDE_CONFIG_DIR;
  delete env.NOVA_SETUP_TELEGRAM_API;
  const parse = (stdout) => { try { return JSON.parse(stdout.trim().split('\n').pop()); } catch { return null; } };
  const run = (args, { input, envOver = {} } = {}) => {
    const r = spawnSync(process.execPath, [join(repo, 'ops', 'setup.mjs'), ...args], { encoding: 'utf8', env: { ...env, ...envOver }, input });
    return { status: r.status, out: r.stdout + r.stderr, result: parse(r.stdout) };
  };
  // Asynchronous, so a Bot API stand-in in this process can answer.
  const runAsync = (args, { input, api } = {}) => new Promise((done) => {
    const child = spawn(process.execPath, [join(repo, 'ops', 'setup.mjs'), ...args], { env: { ...env, ...(api ? { NOVA_SETUP_TELEGRAM_API: api } : {}) } });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { err += d; });
    child.on('close', (status) => done({ status, out: out + err, result: parse(out) }));
    child.stdin.end(input || '');
  });
  const read = (rel) => readFileSync(join(repo, rel), 'utf8');
  return { dir, repo, home, tg, run, runAsync, read, slug: slugOf(repo) };
}

test('check reports each tool and the problems, one JSON line; an allowed missing tool is no problem', () => {
  const w = world();
  const r = w.run(['check']);
  assert.ok([0, 1].includes(r.status), r.out);
  assert.deepEqual(Object.keys(r.result), ['os', 'node', 'git', 'claude', 'bun', 'mux', 'timezone', 'repoPathLength', 'problems']);
  assert.equal(r.result.os, process.platform);
  assert.equal(r.result.node, process.version);
  assert.equal(r.result.timezone, ZONE);
  assert.equal(r.result.repoPathLength, w.repo.length);
  assert.equal(r.status, r.result.problems.length ? 1 : 0);
  const allowAll = w.run(['check', '--allow-missing', 'git,claude,bun,mux']);
  assert.deepEqual(allowAll.result.problems, []);
  assert.equal(allowAll.status, 0);
});

test('personalise fills every placeholder in the files that carry them, JSON-safe in crons.json, and the config', () => {
  const w = world();
  const r = w.run(['personalise', '--assistant', 'Ada', '--owner', "Sam O'Neil", '--timezone', ZONE, '--off-hours', '23:00-07:00']);
  assert.equal(r.status, 0, r.out);
  assert.equal(r.result.outcome, 'personalised');
  assert.equal(r.result.slug, w.slug);
  assert.match(w.read('CLAUDE.md'), /^# Ada\n\nYou work for Sam O'Neil\./);
  assert.ok(w.read('CLAUDE.md').includes(`@~/.claude/projects/${w.slug}/memory/MEMORY.md`));
  assert.equal(w.read('MANUAL.md'), `Off-hours are 23:00-07:00 (${ZONE}).\n`);
  assert.equal(w.read('.claude/agents/nova-worker.md'), 'You serve Ada.\n');
  assert.equal(JSON.parse(w.read('crons.json')).jobs[0].prompt, "[nova-job:advance] For Sam O'Neil, from Ada.");
  assert.match(w.read('README.md'), /\{\{OWNER_NAME\}\}/, 'a file outside the list is left alone');
  const cfg = JSON.parse(w.read('config/nova.json'));
  assert.deepEqual({ ...cfg, _comment: undefined }, { _comment: undefined, assistantName: 'Ada', ownerName: "Sam O'Neil", ownerTelegramChatId: '555', timezone: ZONE, offHours: { start: '23:00', end: '07:00' } });
  assert.equal(cfg._comment, 'fixture', 'the comment is kept');
});

test('personalise refuses a time zone that is not the machine\'s, a bad window or name, and nothing is written', () => {
  const w = world();
  for (const args of [
    ['--assistant', 'Ada', '--owner', 'Sam', '--timezone', OTHER_ZONE],
    ['--assistant', 'Ada', '--owner', 'Sam', '--timezone', 'Not/AZone'],
    ['--assistant', 'Ada', '--owner', 'Sam', '--timezone', ZONE, '--off-hours', '25:00-07:00'],
    ['--assistant', '{{x}}', '--owner', 'Sam', '--timezone', ZONE],
  ]) {
    const r = w.run(['personalise', ...args]);
    assert.equal(r.status, 1, args.join(' '));
    assert.equal(r.result.outcome, 'refused');
  }
  assert.match(w.read('CLAUDE.md'), /\{\{ASSISTANT_NAME\}\}/);
  assert.equal(w.run(['personalise', '--assistant', 'Ada']).status, 2, 'a missing option is a usage error');
});

// A Bot API stand-in: getMe names the bot; getUpdates hands out the given updates once, then nothing (after a short
// pause, as a long poll would). It records every call, never the token.
async function fakeBot({ updates = [], status = 200 } = {}) {
  const calls = [];
  let pending = [...updates];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const [, botPart, method] = url.pathname.split('/');
    calls.push({ method, token: botPart === `bot${TOKEN}`, offset: url.searchParams.get('offset') });
    const send = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (status !== 200) return send(status, { ok: false, description: 'nope' });
    if (method === 'getMe') return send(200, { ok: true, result: { id: 1, is_bot: true, username: 'nova_test_bot' } });
    if (method === 'getUpdates') {
      const off = Number(url.searchParams.get('offset') || 0);
      const out = pending.filter((u) => u.update_id >= off);
      pending = [];
      return setTimeout(() => send(200, { ok: true, result: out }), out.length ? 0 : 150);
    }
    return send(404, { ok: false });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, calls, close: () => new Promise((r) => server.close(r)) };
}

const dm = (updateId, id, from = {}) => ({ update_id: updateId, message: { message_id: updateId, chat: { id, type: 'private' }, from: { id, is_bot: false, ...from }, text: 'hi' } });

test('telegram writes the token to her own folder, pairs with the one person who messaged the bot, and never prints the token', async () => {
  const w = world({ chatId: null });
  mkdirSync(w.tg, { recursive: true });
  writeFileSync(join(w.tg, 'access.json'), JSON.stringify({ dmPolicy: 'pairing', allowFrom: ['42'], groups: { '-100': { requireMention: true } } }));
  const api = await fakeBot({ updates: [dm(7, 987654321, { first_name: 'Sam', username: 'samo' }), dm(8, 987654321, { first_name: 'Sam', username: 'samo' })] });
  try {
    const tokenFile = join(w.dir, 'token.txt');
    writeFileSync(tokenFile, `${TOKEN}\n`);
    const r = await w.runAsync(['telegram', '--token-file', tokenFile, '--wait', '10'], { api: api.url });
    assert.equal(r.status, 0, r.out);
    assert.ok(!r.out.includes(TOKEN.split(':')[1]), 'the token is never printed');
    assert.equal(r.result.outcome, 'telegram-ready');
    assert.equal(r.result.bot, '@nova_test_bot');
    assert.equal(r.result.stateDir, 'state/telegram');
    assert.deepEqual(r.result.sender, { firstName: 'Sam', username: '@samo' }, 'so the installer can ask the owner "is this you?"');
    assert.equal(readFileSync(join(w.tg, '.env'), 'utf8'), `TELEGRAM_BOT_TOKEN=${TOKEN}\n`);
    assert.ok(!existsSync(join(w.dir, 'elsewhere')), 'a TELEGRAM_STATE_DIR in the environment does not steer it');
    if (process.platform !== 'win32') assert.equal(statSync(join(w.tg, '.env')).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(readFileSync(join(w.tg, 'access.json'), 'utf8')), { dmPolicy: 'allowlist', allowFrom: ['987654321'], groups: {}, pending: {} },
      'the plugin\'s own format, allowing the owner and no one else');
    assert.equal(JSON.parse(w.read('config/nova.json')).ownerTelegramChatId, '987654321');
    assert.ok(api.calls.every((c) => c.token), 'every call carries the token, to the stand-in only');
    assert.ok(api.calls.some((c) => c.method === 'getUpdates' && c.offset === '9'), 'the pairing messages are confirmed, so Nova does not get them as new');
  } finally { await api.close(); }
});

test('telegram pairing: two people writing is a refusal, no message in time is no-message, and a refused token says so', async () => {
  const w = world({ chatId: null });
  const tokenFile = join(w.dir, 'token.txt');
  writeFileSync(tokenFile, TOKEN);
  let api = await fakeBot({ updates: [dm(1, 111), dm(2, 222)] });
  try {
    const r = await w.runAsync(['telegram', '--token-file', tokenFile, '--wait', '10'], { api: api.url });
    assert.equal(r.status, 1, r.out);
    assert.equal(r.result.outcome, 'failed');
    assert.match(r.result.problems[0], /2 people messaged the bot/);
    assert.ok(!existsSync(join(w.tg, 'access.json')), 'nobody is allowed');
  } finally { await api.close(); }
  api = await fakeBot();
  try {
    const r = await w.runAsync(['telegram', '--token-file', tokenFile, '--wait', '5'], { api: api.url });
    assert.equal(r.status, 1, r.out);
    assert.equal(r.result.outcome, 'no-message');
    assert.ok(existsSync(join(w.tg, '.env')), 'the token is kept for the next run');
  } finally { await api.close(); }
  api = await fakeBot({ status: 401 });
  try {
    const r = await w.runAsync(['telegram', '--token-file', tokenFile, '--wait', '5'], { api: api.url });
    assert.equal(r.status, 1, r.out);
    assert.match(r.result.problems[0], /refused the token/);
  } finally { await api.close(); }
});

test('telegram --owner-id skips pairing; a token of the wrong shape, an id that is not digits, a bad wait and a usage that names no token are refused', () => {
  const w = world({ chatId: null });
  let r = w.run(['telegram', '--owner-id', '987654321', '--token-stdin'], { input: TOKEN });
  assert.equal(r.status, 0, r.out);
  assert.deepEqual(JSON.parse(readFileSync(join(w.tg, 'access.json'), 'utf8')).allowFrom, ['987654321']);
  assert.equal(r.result.sender, undefined);
  const bad = join(w.dir, 'bad.txt');
  writeFileSync(bad, 'not-a-token');
  const fresh = world({ chatId: null });
  r = fresh.run(['telegram', '--owner-id', '987654321', '--token-file', bad]);
  assert.equal(r.status, 1);
  assert.ok(!existsSync(join(fresh.tg, '.env')));
  assert.equal(w.run(['telegram', '--owner-id', '@sam', '--token-stdin'], { input: TOKEN }).status, 1);
  assert.equal(w.run(['telegram', '--wait', '1', '--token-stdin'], { input: TOKEN }).status, 1);
  assert.equal(w.run(['telegram', '--owner-id', '1']).status, 2);
});

test('personalise relinks the memory imports on every run: a moved repo finds its memory again', () => {
  const w = world();
  assert.equal(w.run(['personalise', '--assistant', 'Ada', '--owner', 'Sam', '--timezone', ZONE]).status, 0);
  writeFileSync(join(w.repo, 'CLAUDE.md'), w.read('CLAUDE.md').replaceAll(w.slug, 'C--old-place-nova'));
  const r = w.run(['personalise']);
  assert.equal(r.status, 0, r.out);
  assert.equal(r.result.outcome, 'relinked');
  assert.equal(r.result.relinked, true);
  assert.ok(w.read('CLAUDE.md').includes(`@~/.claude/projects/${w.slug}/memory/MEMORY.md`));
  assert.ok(!w.read('CLAUDE.md').includes('C--old-place-nova'));
  assert.equal(w.run(['personalise', '--assistant', 'Ada', '--owner', 'Sam', '--timezone', ZONE]).status, 0, 'the same choices again are fine');
});

test('personalise refuses to change a choice once made (Nova edits herself), and finishes a half-done run from the config', () => {
  const w = world();
  assert.equal(w.run(['personalise', '--assistant', 'Ada', '--owner', 'Sam', '--timezone', ZONE]).status, 0);
  for (const args of [['--assistant', 'Bea'], ['--owner', 'Kim'], ['--off-hours', '23:00-06:00']]) {
    const r = w.run(['personalise', ...args]);
    assert.equal(r.status, 1, args.join(' '));
    assert.equal(r.result.outcome, 'refused');
    assert.match(r.result.problems[0], /Ask Ada to change it; she edits herself/);
  }
  assert.match(w.read('CLAUDE.md'), /^# Ada/);
  // A file that still carries a placeholder (an interrupted run) is filled from the recorded choices.
  writeFileSync(join(w.repo, 'procedures', 'morning-briefing.md'), 'Good morning, {{OWNER_NAME}}.\n');
  const r = w.run(['personalise']);
  assert.equal(r.status, 0, r.out);
  assert.equal(w.read('procedures/morning-briefing.md'), 'Good morning, Sam.\n');
});

test('telegram with an owner already paired refuses unless --replace, and writes nothing: re-pairing is a guarded change', () => {
  const w = world({ chatId: null });
  assert.equal(w.run(['telegram', '--owner-id', '987654321', '--token-stdin'], { input: TOKEN }).status, 0);
  const env = readFileSync(join(w.tg, '.env'), 'utf8');
  const access = readFileSync(join(w.tg, 'access.json'), 'utf8');
  const OTHER = '123456789:AAAnotherFixtureTokenThatIsLongEnough_q';
  const r = w.run(['telegram', '--owner-id', '111', '--token-stdin'], { input: OTHER });
  assert.equal(r.status, 1, r.out);
  assert.equal(r.result.outcome, 'refused');
  assert.match(r.result.problems[0], /already paired.*--replace/);
  assert.equal(readFileSync(join(w.tg, '.env'), 'utf8'), env, 'the token is untouched');
  assert.equal(readFileSync(join(w.tg, 'access.json'), 'utf8'), access, 'the allowlist is untouched');
  assert.equal(JSON.parse(w.read('config/nova.json')).ownerTelegramChatId, '987654321');
  const again = w.run(['telegram', '--owner-id', '111', '--token-stdin', '--replace'], { input: OTHER });
  assert.equal(again.status, 0, again.out);
  assert.deepEqual(JSON.parse(readFileSync(join(w.tg, 'access.json'), 'utf8')).allowFrom, ['111']);
  assert.equal(JSON.parse(w.read('config/nova.json')).ownerTelegramChatId, '111');
  assert.equal(readFileSync(join(w.tg, '.env'), 'utf8'), `TELEGRAM_BOT_TOKEN=${OTHER}\n`);
  assert.equal(w.run(['telegram', '--owner-id', '1', '--replace']).status, 2, '--replace still needs a token');
});

test('personalise finishes when the placeholders are filled but the config lacks the choices: it writes them', () => {
  const w = world();
  assert.equal(w.run(['personalise', '--assistant', 'Ada', '--owner', 'Sam', '--timezone', ZONE]).status, 0);
  writeFileSync(join(w.repo, 'config', 'nova.json'), JSON.stringify({ _comment: 'fixture', ownerTelegramChatId: '555' }));
  const r = w.run(['personalise', '--assistant', 'Ada', '--owner', 'Sam', '--timezone', ZONE, '--off-hours', '23:00-07:00']);
  assert.equal(r.status, 0, r.out);
  const cfg = JSON.parse(w.read('config/nova.json'));
  assert.deepEqual({ a: cfg.assistantName, o: cfg.ownerName, t: cfg.timezone, h: cfg.offHours, id: cfg.ownerTelegramChatId },
    { a: 'Ada', o: 'Sam', t: ZONE, h: { start: '23:00', end: '07:00' }, id: '555' });
  // Once the config holds them, a different choice is refused as before.
  assert.equal(w.run(['personalise', '--owner', 'Kim']).status, 1);
});

test('memory-init runs the store\'s own initialiser and reports its line', () => {
  const w = world();
  const r = w.run(['memory-init']);
  assert.equal(r.status, 0, r.out);
  assert.equal(r.result.outcome, 'memory-ready');
  assert.equal(r.result.line, 'apply: store initialised /fixture');
  writeFileSync(join(w.repo, 'state', 'hooks', 'apply.mjs'), 'process.exit(1);\n');
  assert.equal(w.run(['memory-init']).status, 1);
});

test('verify --dry passes a complete install and skips the live checks; it names each problem otherwise', () => {
  const w = world();
  let r = w.run(['verify', '--dry']);
  assert.equal(r.status, 1);
  const failed = r.result.checks.filter((c) => c.ok === false).map((c) => c.name);
  assert.deepEqual(failed, ['placeholders', 'config', 'memory-store', 'claude-imports', 'transcript-dir', 'first-run']);
  assert.deepEqual(r.result.checks.filter((c) => c.skipped).map((c) => c.name), ['telegram', 'service', 'service-node', 'heartbeat']);

  assert.equal(w.run(['personalise', '--assistant', 'Ada', '--owner', 'Sam', '--timezone', ZONE]).status, 0);
  const project = join(w.home, '.claude', 'projects', w.slug);
  const store = join(project, 'memory');
  mkdirSync(join(store, '.git'), { recursive: true });
  writeFileSync(join(store, 'MEMORY.md'), '# core\n');
  writeFileSync(join(store, 'RULINGS.md'), '# rulings\n');
  claudeJson(w.home, { [w.repo]: { hasTrustDialogAccepted: true, hasClaudeMdExternalIncludesApproved: true } });
  r = w.run(['verify', '--dry']);
  assert.equal(r.status, 0, JSON.stringify(r.result));
  assert.equal(r.result.ok, true);
  assert.deepEqual(r.result.checks.map((c) => c.name), ['placeholders', 'config', 'memory-store', 'claude-imports', 'transcript-dir', 'first-run', 'settings', 'telegram', 'service', 'service-node', 'heartbeat']);

  // Without --dry the live checks run and report separately, even though the run fails.
  r = w.run(['verify']);
  assert.equal(r.status, 1);
  const live = Object.fromEntries(r.result.checks.map((c) => [c.name, c]));
  for (const name of ['telegram', 'service', 'service-node', 'heartbeat']) assert.equal(live[name].ok, false, name);

  writeFileSync(join(w.repo, '.claude', 'settings.json'), '{ not json');
  r = w.run(['verify', '--dry']);
  assert.equal(r.result.checks.find((c) => c.name === 'settings').ok, false);
});

test('re-pairing with --replace --owner-id writes the allowlist and chat id without one Bot API call: it never polls beside her running plugin', async () => {
  const w = world({ chatId: null });
  assert.equal(w.run(['telegram', '--owner-id', '987654321', '--token-stdin'], { input: TOKEN }).status, 0);
  const tokenFile = join(w.tg, '.env');
  const api = await fakeBot({ updates: [dm(1, 222)] });
  try {
    const r = await w.runAsync(['telegram', '--token-file', tokenFile, '--owner-id', '444', '--replace'], { api: api.url });
    assert.equal(r.status, 0, r.out);
    assert.equal(api.calls.length, 0, 'no getMe, no getUpdates: a second poller would get 409 from Telegram');
    assert.deepEqual(JSON.parse(readFileSync(join(w.tg, 'access.json'), 'utf8')).allowFrom, ['444']);
    assert.equal(JSON.parse(w.read('config/nova.json')).ownerTelegramChatId, '444');
    assert.equal(readFileSync(tokenFile, 'utf8'), `TELEGRAM_BOT_TOKEN=${TOKEN}\n`, 'the token round-trips from its own file');
  } finally { await api.close(); }
});

// Claude Code's own record of a folder (~/.claude.json, or .claude.json in CLAUDE_CONFIG_DIR): its projects map, keyed by
// folder path, holds whether the trust prompt and the external-imports prompt were accepted there.
function claudeJson(dir, projects) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '.claude.json'), JSON.stringify({ numStartups: 3, projects }));
}

test('verify first-run: ok only when Claude Code has recorded both prompts accepted for this folder, read from CLAUDE_CONFIG_DIR when set', () => {
  const w = world();
  const check = (envOver) => w.run(['verify', '--dry'], { envOver }).result.checks.find((c) => c.name === 'first-run');
  let c = check();
  assert.equal(c.ok, false);
  assert.match(c.detail, /start claude in this folder.*trust.*imports/i);
  claudeJson(w.home, { [join(w.dir, 'other')]: { hasTrustDialogAccepted: true, hasClaudeMdExternalIncludesApproved: true } });
  assert.equal(check().ok, false, 'another folder\'s record does not count');
  claudeJson(w.home, { [w.repo]: { hasTrustDialogAccepted: true } });
  c = check();
  assert.equal(c.ok, false);
  assert.match(c.detail, /external imports/);
  claudeJson(w.home, { [w.repo]: { hasClaudeMdExternalIncludesApproved: true } });
  assert.match(check().detail, /trust/);
  // Claude Code may spell the folder with the other slash or, on Windows, another case.
  const spelt = process.platform === 'win32' ? `${w.repo.replace(/\\/g, '/').toUpperCase()}/` : `${w.repo}/`;
  claudeJson(w.home, { [spelt]: { hasTrustDialogAccepted: true, hasClaudeMdExternalIncludesApproved: true } });
  assert.equal(check().ok, true, JSON.stringify(check()));
  const cfgDir = join(w.dir, 'claude-config');
  assert.equal(check({ CLAUDE_CONFIG_DIR: cfgDir }).ok, false, 'CLAUDE_CONFIG_DIR is the one place looked at when set');
  claudeJson(cfgDir, { [w.repo]: { hasTrustDialogAccepted: true, hasClaudeMdExternalIncludesApproved: true } });
  assert.equal(check({ CLAUDE_CONFIG_DIR: cfgDir }).ok, true);
  writeFileSync(join(w.home, '.claude.json'), '{ not json');
  assert.equal(check().ok, false);
});
