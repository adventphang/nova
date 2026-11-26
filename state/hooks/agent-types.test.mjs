// agent-types.test.mjs — the four dispatch types in .claude/agents/ stay locked down: model, deny list,
// the subagent baseline and standing rules word for word (docs/agent-baseline.md, their one source).
// Run: node --test state/hooks/agent-types.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const norm = (s) => s.replace(/\s+/g, ' ').trim();
const MODELS = { 'nova-orchestrator': 'opus', 'nova-worker': 'sonnet', 'nova-reviewer': 'opus', 'nova-legwork': 'haiku' };
const DENY = readFileSync(join(REPO, 'state', 'hooks', 'fixtures', 'agent-types-deny.txt'), 'utf8')
  .split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));

function load(name) {
  const raw = readFileSync(join(REPO, '.claude', 'agents', `${name}.md`), 'utf8').replace(/\r\n/g, '\n');
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(raw);
  assert.ok(m, `${name}: frontmatter`);
  const get = (k) => (new RegExp(`^${k}: (.*)$`, 'm').exec(m[1]) || [])[1];
  const list = get('disallowedTools').split(',').map((x) => x.trim()).filter(Boolean);
  return { name: get('name'), model: get('model'), desc: get('description'), deny: list, body: m[2] };
}

const manual = norm(readFileSync(join(REPO, 'MANUAL.md'), 'utf8'));
const baseline = norm(readFileSync(join(REPO, 'docs', 'agent-baseline.md'), 'utf8').replace(/<!--[\s\S]*?-->/, ''));
const clause = (re) => { const m = re.exec(baseline); assert.ok(m, `the baseline carries ${re}`); return m[0]; };
const CLAUSES = {
  1: clause(/\(1\) finish the work in this turn: .*?which the harness blocks\./),
  2: clause(/\(2\) Stop or signal only processes you started.*?name it and its PID in your hand-back\./),
  3: clause(/\(3\) Take the time from .*?check its time against now\./),
  4: clause(/\(4\) Write any script longer than one line.*?goes in a scratchpad script\./),
  5: clause(/\(5\) Never open, cat or print.*?Get-ChildItem env:`\)\./),
  6: clause(/\(6\) If you spawn a child agent.*?and hand back\./),
};

test('the Manual points to the standing rules instead of copying them', () => {
  assert.ok(manual.includes('`docs/agent-baseline.md`'), 'MANUAL names docs/agent-baseline.md');
  for (const [n, text] of Object.entries(CLAUSES)) assert.ok(!manual.includes(text), `MANUAL copies clause (${n})`);
});

test('exactly the four types ship', () => {
  const names = readdirSync(join(REPO, '.claude', 'agents')).filter((f) => f.endsWith('.md')).map((f) => f.slice(0, -3)).sort();
  assert.deepEqual(names, Object.keys(MODELS).sort());
});

test('the baseline names the gate, the Doors and the exclusions', () => {
  for (const s of ['Send, Post, Spend or Destroy', 'You never cross a Door yourself.', '`EXCLUSIONS.md`', 'names Opus, Sonnet or Haiku.']) {
    assert.ok(baseline.includes(s), s);
  }
});

for (const [name, model] of Object.entries(MODELS)) {
  test(`${name}: name, model, deny list, body`, () => {
    const t = load(name);
    assert.equal(t.name, name);
    assert.equal(t.model, model);
    assert.match(t.desc, /^"[^"]+'s background dispatch type:/, 'description prefix');
    for (const d of DENY) assert.ok(t.deny.includes(d), `${name} denies ${d}`);
    assert.ok(!t.deny.includes('Bash') && !t.deny.includes('PowerShell'), 'Bash and PowerShell stay');
    assert.equal(t.deny.includes('Agent'), name !== 'nova-orchestrator', 'Agent denied in leaves only');
    assert.equal(t.deny.includes('SendMessage'), name !== 'nova-orchestrator', 'SendMessage denied in leaves only');
    const ro = ['Edit', 'Write', 'NotebookEdit'].map((x) => t.deny.includes(x));
    assert.deepEqual(ro, name === 'nova-reviewer' ? [true, true, true] : [false, false, false]);
    const body = norm(t.body);
    assert.ok(body.includes(baseline), 'the subagent baseline (docs/agent-baseline.md), word for word');
    for (const [n, text] of Object.entries(CLAUSES)) assert.ok(body.includes(text), `clause (${n}) matches MANUAL`);
    assert.ok(body.includes('`MANUAL.md`, *Platform notes*'), 'points to the platform notes');
  });
}
