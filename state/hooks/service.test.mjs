// service.test.mjs: the host service (ops/service.mjs), print-only: the Task Scheduler XML and the systemd unit it
// would install, the PATH a unit carries, and its argument rules. Nothing here installs, starts or removes a service.
// Run: node --test state/hooks/service.test.mjs   (or: node state/hooks/test-all.mjs)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { windowsXml, systemdUnit, unitPath, servicePath, parseArgs, nodeFromTaskArgs, nodeFromUnit } from '../../ops/service.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SERVICE = join(HERE, '..', '..', 'ops', 'service.mjs');
const run = (...args) => {
  const r = spawnSync(process.execPath, [SERVICE, ...args], { encoding: 'utf8' });
  return { status: r.status, out: r.stdout, result: JSON.parse(r.stdout.trim().split('\n').pop()) };
};

test('the Windows task: the current user, no elevation, logon plus a five-minute repeat, ignore-new, restart on failure, hidden host', () => {
  const xml = windowsXml({ name: 'nova-host', repo: 'C:/Users/sam/nova', node: 'C:/Program Files/nodejs/node.exe', user: 'BOX\\sam', now: Date.parse('2026-01-02T03:04:05') });
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-16"\?>/);
  assert.match(xml, /<LogonTrigger>\s*<Enabled>true<\/Enabled>\s*<UserId>BOX\\sam<\/UserId>\s*<Delay>PT1M<\/Delay>/);
  assert.match(xml, /<TimeTrigger>\s*<Repetition>\s*<Interval>PT5M<\/Interval>\s*<StopAtDurationEnd>false<\/StopAtDurationEnd>\s*<\/Repetition>\s*<StartBoundary>2026-01-02T03:04:05<\/StartBoundary>/);
  assert.doesNotMatch(xml, /<Duration>/, 'the repeat has no end');
  assert.match(xml, /<LogonType>InteractiveToken<\/LogonType>\s*<RunLevel>LeastPrivilege<\/RunLevel>/);
  assert.match(xml, /<MultipleInstancesPolicy>IgnoreNew<\/MultipleInstancesPolicy>/);
  assert.match(xml, /<DisallowStartIfOnBatteries>false<\/DisallowStartIfOnBatteries>\s*<StopIfGoingOnBatteries>false<\/StopIfGoingOnBatteries>/);
  assert.match(xml, /<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/);
  assert.match(xml, /<RestartOnFailure>\s*<Interval>PT1M<\/Interval>\s*<Count>3<\/Count>/);
  assert.match(xml, /<Command>%SystemRoot%\\System32\\wscript\.exe<\/Command>/);
  assert.match(xml, /<Arguments>\/\/B \/\/NoLogo &quot;C:\\Users\\sam\\nova\\ops\\clock\\host-hidden\.js&quot; &quot;C:\\Program Files\\nodejs\\node\.exe&quot; &quot;C:\\Users\\sam\\nova\\ops\\clock\\host\.mjs&quot;<\/Arguments>/);
  assert.match(xml, /<WorkingDirectory>C:\\Users\\sam\\nova<\/WorkingDirectory>/);
  assert.doesNotMatch(xml, /--dry/);
  const dry = windowsXml({ name: 'nova-test', repo: 'C:/r', node: 'C:/n/node.exe', user: 'sam', dry: true });
  assert.match(dry, /host\.mjs&quot; --dry<\/Arguments>/);
});

test('the Windows XML escapes what XML must', () => {
  const xml = windowsXml({ name: 'n', repo: 'C:/A&B/<nova>', node: 'C:/n/node.exe', user: 'BOX\\s&m' });
  assert.match(xml, /C:\\A&amp;B\\&lt;nova&gt;/);
  assert.match(xml, /<UserId>BOX\\s&amp;m<\/UserId>/);
  assert.doesNotMatch(xml, /A&B/);
});

test('the systemd unit: the repo, the captured PATH, the absolute node, restart always after a minute, the host alone stopped, wanted by default', () => {
  const unit = systemdUnit({ repo: '/home/sam/nova', node: '/home/sam/.nvm/versions/node/v24/bin/node', path: '/home/sam/.nvm/versions/node/v24/bin:/usr/bin' });
  assert.equal(unit, `[Unit]
Description=Nova host (/home/sam/nova)
After=default.target

[Service]
Type=simple
WorkingDirectory=/home/sam/nova
Environment="PATH=/home/sam/.nvm/versions/node/v24/bin:/usr/bin"
ExecStart="/home/sam/.nvm/versions/node/v24/bin/node" "/home/sam/nova/ops/clock/host.mjs"
Restart=always
RestartSec=60
KillMode=process

[Install]
WantedBy=default.target
`);
  assert.match(systemdUnit({ repo: '/r', node: '/n', path: '/b', dry: true }), /^ExecStart="\/n" "\/r\/ops\/clock\/host\.mjs" --dry$/m);
  assert.match(systemdUnit({ repo: '/r 100%', node: '/n', path: '/b' }), /^WorkingDirectory=\/r 100%%$/m, 'a % is doubled for systemd, and the path is not quoted');
});

test('status reads back the node the service runs, from the task arguments or the unit, as install wrote them', () => {
  const xml = windowsXml({ name: 'n', repo: 'C:/r', node: 'C:/Program Files/nodejs/node.exe', user: 'sam' });
  const args = /<Arguments>([^<]*)<\/Arguments>/.exec(xml)[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  assert.equal(nodeFromTaskArgs(args), 'C:\\Program Files\\nodejs\\node.exe');
  assert.equal(nodeFromTaskArgs(''), null);
  assert.equal(nodeFromUnit(systemdUnit({ repo: '/r', node: '/opt/node 100%/bin/node', path: '/b' })), '/opt/node 100%/bin/node');
  assert.equal(nodeFromUnit('[Service]\n'), null);
});

test('the unit PATH: the tool folders found now, then ~/.bun/bin and ~/.local/bin, then the shell\'s PATH, each once', () => {
  const path = servicePath({ pathValue: '/usr/local/bin:/usr/bin:/home/sam/.local/bin', node: '/opt/node/bin/node', home: '/home/sam',
    found: ['/home/sam/.local/bin', '/usr/bin', '/usr/bin', null] });
  assert.equal(path, '/opt/node/bin:/home/sam/.local/bin:/usr/bin:/home/sam/.bun/bin:/usr/local/bin');
});

test('the unit lives in the user\'s systemd folder, under XDG_CONFIG_HOME when that is set', () => {
  assert.equal(unitPath({ name: 'nova-host', env: {}, home: '/home/sam' }).replace(/\\/g, '/'), '/home/sam/.config/systemd/user/nova-host.service');
  assert.equal(unitPath({ name: 'nova-host', env: { XDG_CONFIG_HOME: '/cfg' }, home: '/home/sam' }).replace(/\\/g, '/'), '/cfg/systemd/user/nova-host.service');
});

test('arguments: four commands, a plain name, --dry only for print and install', () => {
  assert.deepEqual(parseArgs(['print']), { cmd: 'print', name: 'nova-host', dry: false });
  assert.deepEqual(parseArgs(['install', '--name', 'nova-verify', '--dry']), { cmd: 'install', name: 'nova-verify', dry: true });
  for (const bad of [[], ['start'], ['print', '--name', 'bad name'], ['print', '--name', '../x'], ['status', '--dry'], ['print', '--force']]) {
    assert.throws(() => parseArgs(bad), /usage|unknown|--name|--dry/, bad.join(' '));
  }
});

test('print changes nothing and shows this OS\'s definition; a usage error exits 2', () => {
  const r = run('print', '--name', 'nova-test-print', '--dry');
  assert.equal(r.status, 0, r.out);
  assert.equal(r.result.outcome, 'print');
  assert.equal(r.result.os, process.platform);
  assert.equal(r.result.dry, true);
  if (process.platform === 'win32') {
    assert.equal(r.result.task, '\\Nova\\nova-test-print');
    assert.match(r.result.xml, /--dry<\/Arguments>/);
  } else {
    assert.match(r.result.unit, /nova-test-print\.service$/);
    assert.match(r.result.text, /--dry$/m);
    assert.match(r.result.path, /\.bun\/bin/);
  }
  assert.equal(run('nonsense').status, 2);
});

test('status of a service that is not installed says so, and changes nothing', () => {
  const r = run('status', '--name', 'nova-test-never-installed');
  assert.equal(r.status, 0, r.out);
  assert.equal(r.result.installed, false);
  assert.equal(r.result.running, false);
});
