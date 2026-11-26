// inject-door.test.mjs — notes surface before a Door and after compaction (state/hooks/inject-door.mjs,
// formats §10).
// Run: node --test state/hooks/inject-door.test.mjs  (or: node state/hooks/test-all.mjs)
//
// The hook runs as its own process, fed the hook event JSON on stdin, against a throwaway store,
// state folder and transcript (memory-test-world.mjs). Each test asserts only on what it prints,
// its exit code and the state files it writes. Two entries: PreToolUse on the step before a Door
// and on the Door itself (inform only: never a decision, never exit 2), and SessionStart after a
// compaction. The golden store (fixtures/memory/golden/) supplies realistic distractors.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import { world, run, makeNote, commitSheet } from './memory-test-world.mjs';
import { DOOR_MATCHER, doorText } from './inject-door.mjs';

const HERE = import.meta.dirname;
const GOLDEN = join(HERE, 'fixtures', 'memory', 'golden');
const NOTES = JSON.parse(readFileSync(join(GOLDEN, 'notes.json'), 'utf8')).notes;
const NOW = '2026-10-19T02:00:00.000Z';
const HEADER = 'Notes on file that may bear on this:';

// The owner's currency ruling. Invented wording.
const POUNDS = makeNote('amounts-in-pounds', {
  description: 'Give every amount in pounds first, never only in USD or another currency.',
  kind: 'reference', type: 'preference', subject: 'amounts', provenance: 'owner-stated', anchor: 'transcript',
  ruling: 'pounds is how my brain reads numbers, so amounts go in pounds',
  body: 'Convert USD or EUR figures at the day\'s rate, show pounds first and the original after it.',
});
// A note keyed on a recipient: it can only match through the address.
const ZARA = makeNote('zara-quill-invoices', {
  description: 'Zara Quillfeather at the letting agent wants every invoice query copied to her accounts desk.',
  kind: 'reference', subject: 'zara-quillfeather', provenance: 'self',
  body: 'She replies faster when her accounts desk is copied.',
});

function store(extra = {}) {
  const out = {};
  for (const { slug, ...o } of NOTES) out[slug] = makeNote(slug, o);
  return { ...out, 'amounts-in-pounds': POUNDS, 'zara-quill-invoices': ZARA, ...extra };
}

let sessions = 0;
const newSession = () => `d00e${String(++sessions).padStart(4, '0')}-0000-4000-8000-000000000000`;
let ids = 0;

function invoke(w, event, { now = NOW, args = [], env = {} } = {}) {
  const r = run(w, args, event, { script: 'inject-door.mjs', env: { NOVA_NOW: now, ...env } });
  assert.equal(r.status, 0, `exit 0, never 2 (stderr: ${r.stderr})`);
  return r;
}

function hook(w, event, o = {}) {
  const r = invoke(w, event, o);
  if (!r.stdout.trim()) return null;
  const out = JSON.parse(r.stdout).hookSpecificOutput;
  assert.equal(out.permissionDecision, undefined, 'never a permission decision');
  return out;
}

const toolCall = (w, tool, input, o = {}) => hook(w, {
  hook_event_name: 'PreToolUse', session_id: o.session || newSession(), transcript_path: o.transcript || join(w.root, 'none.jsonl'),
  cwd: o.cwd || w.root, permission_mode: 'auto', tool_name: tool, tool_input: input, tool_use_id: `toolu_${++ids}`, ...(o.extra || {}),
}, o);

const slugsOf = (out) => [...out.additionalContext.matchAll(/\[([a-z0-9-]+)\]/g)].map((m) => m[1]);

const USD_BODY = 'Hi Zara, the renewal amount is USD 4,500 for the year, payable by 30 November. Regards, Nova';
// A shell Door: a comment on a shared issue, a Post. `extra` adds flags that carry no draft text.
const SEND = (body, extra = '') => `gh issue comment 12 --body '${body}'${extra}`;

// ---------------------------------------------------------------------------
// The acceptance case: a draft in the wrong currency.
// ---------------------------------------------------------------------------

test('a USD draft at a Door brings the amounts-in-pounds ruling, and the tool proceeds', () => {
  const w = world({ notes: store() });
  const out = toolCall(w, 'Bash', { command: SEND(USD_BODY, ' --repo club/notes'), description: 'Comment on the renewal issue' });
  assert.ok(out, 'something is injected');
  assert.equal(out.hookEventName, 'PreToolUse');
  assert.ok(out.additionalContext.startsWith(HEADER), out.additionalContext);
  assert.match(out.additionalContext, /- The owner's ruling \[amounts-in-pounds\]: Give every amount in pounds first/);
});

test('a ruling the session has loaded on the sheet still surfaces at the Door', () => {
  // The per-message push skips it as resident; the Door is the last look before a send, so it never does.
  const w = world({ notes: store() });
  commitSheet(w, '2026-10-18T22:00:00Z');
  assert.match(readFileSync(join(w.store, 'RULINGS.md'), 'utf8'), /\(amounts-in-pounds\.md\)/, 'the ruling is on the sheet');
  const t = join(w.root, 'loaded.jsonl');
  writeFileSync(t, `${JSON.stringify({ type: 'user', uuid: 'boot', timestamp: '2026-10-18T23:00:00.000Z', message: { role: 'user', content: 'boot' } })}\n`);
  const session = newSession();
  const asked = run(w, [], { hook_event_name: 'UserPromptSubmit', session_id: session, transcript_path: t, prompt: 'What is the renewal amount in USD again?' },
    { script: 'inject.mjs', env: { NOVA_NOW: NOW } });
  assert.doesNotMatch(asked.stdout, /amounts-in-pounds/, 'resident for the per-message push');
  const out = toolCall(w, 'Bash', { command: SEND(USD_BODY) }, { session, transcript: t });
  assert.ok(out && slugsOf(out).includes('amounts-in-pounds'), 'still brought at the Door');
});

test('the same draft in pounds brings no currency ruling: the draft text is what is ranked', () => {
  const w = world({ notes: store() });
  const plain = 'Hi Zara, the renewal is due by 30 November for the year. Regards, Nova';
  assert.equal(toolCall(w, 'Bash', { command: SEND(plain) }), null);
});

test('a Gmail draft (the step before the Send) and the Send itself both inform', () => {
  const w = world({ notes: store() });
  const draft = { to: ['tom@example.test'], subject: 'Renewal', body: USD_BODY };
  assert.ok(slugsOf(toolCall(w, 'mcp__claude_ai_Gmail__create_draft', draft)).includes('amounts-in-pounds'), 'the draft');
  assert.ok(slugsOf(toolCall(w, 'mcp__claude_ai_Gmail__send_message', draft)).includes('amounts-in-pounds'), 'the Send, in a new session');
});

test('recipients are ranked: a draft to Zara brings the note about her, though the body never names her', () => {
  const w = world({ notes: store() });
  const out = toolCall(w, 'mcp__claude_ai_Gmail__create_draft', {
    to: ['zara.quillfeather@vendor.example.test'], subject: 'Question on the March invoice', body: 'Could you check the March invoice for me?',
  });
  assert.ok(out && slugsOf(out).includes('zara-quill-invoices'), out && out.additionalContext);
});

test('a calendar invite is a Door: the attendee brings the note about her', () => {
  const w = world({ notes: store() });
  const out = toolCall(w, 'mcp__claude_ai_Google_Calendar__create_event', {
    summary: 'Flat inspection', attendees: [{ email: 'zara.quillfeather@lettings.example.test' }], start: '2026-10-21T10:00:00',
  });
  assert.ok(out && slugsOf(out).includes('zara-quill-invoices'), out && out.additionalContext);
});

// The matcher, written out independently of the module (PLAN contract C7).
const C7 = '^(Bash|PowerShell|mcp__claude_ai_Gmail__(send_message|create_draft|update_draft|reply|forward)|mcp__claude_ai_Google_Calendar__(create_event|update_event|respond_to_event))$';
const MCP_DOORS = [
  'mcp__claude_ai_Gmail__send_message', 'mcp__claude_ai_Gmail__create_draft', 'mcp__claude_ai_Gmail__update_draft',
  'mcp__claude_ai_Gmail__reply', 'mcp__claude_ai_Gmail__forward',
  'mcp__claude_ai_Google_Calendar__create_event', 'mcp__claude_ai_Google_Calendar__update_event', 'mcp__claude_ai_Google_Calendar__respond_to_event',
];
// Inside the house, a message to the owner themselves, or a connector the matcher does not name: never a Door here.
const NOT_DOORS = [
  'Read', 'Write', 'Edit', 'Grep', 'Agent', 'WebFetch', 'mcp__plugin_telegram_telegram__reply',
  'mcp__claude_ai_Gmail__search_threads', 'mcp__claude_ai_Gmail__get_thread', 'mcp__claude_ai_Google_Calendar__list_events',
  'mcp__claude_ai_Google_Drive__search_files',
];
const draftInput = { to: ['tom@example.test'], body: USD_BODY, nested: { inputs: { commentBody: USD_BODY } } };

test('DOOR_MATCHER is exactly the contract string, and takes every Door tool and no other', () => {
  assert.equal(DOOR_MATCHER, C7);
  const matcher = new RegExp(DOOR_MATCHER);
  for (const tool of [...MCP_DOORS, 'Bash', 'PowerShell']) assert.ok(matcher.test(tool), tool);
  for (const tool of NOT_DOORS) assert.ok(!matcher.test(tool), tool);
});

test('every Door and draft tool informs on a USD draft; tools inside the house never do', () => {
  const w = world({ notes: store() });
  for (const tool of MCP_DOORS) {
    const out = toolCall(w, tool, draftInput);
    assert.ok(out && slugsOf(out).includes('amounts-in-pounds'), tool);
  }
  for (const tool of NOT_DOORS) assert.equal(toolCall(w, tool, { ...draftInput, file_path: 'x.md', command: SEND(USD_BODY) }), null, tool);
});

test('ids and attachments are not ranked', () => {
  const w = world({ notes: store() });
  const input = {
    draftId: 'usd amount usd amount', messageId: 'usd amount', body: 'See you soon',
    attachments: [{ filename: 'usd amount.pdf', content: 'dXNkIGFtb3VudA==' }],
  };
  assert.equal(toolCall(w, 'mcp__claude_ai_Gmail__send_message', input), null);
});

// ---------------------------------------------------------------------------
// Bash and PowerShell Doors: read from the command line, and the draft file it names.
// ---------------------------------------------------------------------------

function draftFiles(w) {
  const dir = join(w.root, 'scratch');
  mkdirSync(dir, { recursive: true });
  const text = join(dir, 'comment.txt');
  writeFileSync(text, USD_BODY);
  return { dir, text };
}

test('shell Doors: gh pull requests and issues, inline or from a body file, through either shell tool', () => {
  const w = world({ notes: store() });
  const f = draftFiles(w);
  const commands = {
    'pr create': `gh pr create --title "Renewal" --body "${USD_BODY}"`,
    'pr comment, short flag': `gh pr comment 7 -b "${USD_BODY}"`,
    'issue comment from a body file': `gh issue comment 12 --body-file ${f.text}`,
    'issue create, -f file': `gh issue create --title Renewal -f ${f.text}`,
    'gh after cd': `cd /work/club && gh issue comment 12 --body "${USD_BODY}"`,
    'gh by path': `/usr/local/bin/gh pr review 7 --body "${USD_BODY}"`,
    'gh.exe': `gh.exe issue edit 12 --body "${USD_BODY}"`,
  };
  for (const [name, command] of Object.entries(commands)) {
    const out = toolCall(w, 'Bash', { command });
    assert.ok(out && slugsOf(out).includes('amounts-in-pounds'), name);
  }
  const ps = toolCall(w, 'PowerShell', { command: "gh pr comment 7 --body 'Hi, the amount is USD 4,500.'" });
  assert.ok(ps && slugsOf(ps).includes('amounts-in-pounds'), 'the PowerShell tool');
});

test('git push is a Door with no draft text: recognised, never ranked on its own', () => {
  assert.equal(doorText({ tool_name: 'Bash', tool_input: { command: 'git push origin main' } }), '');
  assert.equal(doorText({ tool_name: 'Bash', tool_input: { command: 'git -C . status' } }), null);
  assert.equal(doorText({ tool_name: 'Bash', tool_input: { command: 'git pull' } }), null);
  const w = world({ notes: store() });
  assert.equal(toolCall(w, 'Bash', { command: 'git push origin main' }), null, 'nothing to rank, nothing pushed');
});

test('shell commands that are not a Door bring nothing, whatever they mention', () => {
  const w = world({ notes: store() });
  const f = draftFiles(w);
  const commands = [
    `cat ${f.text}`, `echo "${USD_BODY}"`, 'git status', 'git log --oneline -3',
    `gh pr view 12 --comments --jq "${USD_BODY}"`, `gh issue list --search "${USD_BODY}"`,
    `grep -n "gh pr create ${USD_BODY}" MANUAL.md`,
  ];
  for (const command of commands) assert.equal(toolCall(w, 'Bash', { command }), null, command);
});

test('a draft file under secrets, or a .env file, is never read', () => {
  const w = world({ notes: store() });
  const repo = join(w.root, 'repo');
  const dir = join(repo, 'state', 'secrets');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'reply.txt'), USD_BODY);
  writeFileSync(join(w.root, '.env.reply'), USD_BODY);
  for (const file of [join(dir, 'reply.txt'), join(w.root, '.env.reply')]) {
    const command = `gh issue comment 12 --body-file ${file}`;
    assert.equal(toolCall(w, 'Bash', { command }, { env: { NOVA_REPO_DIR: repo } }), null, file);
  }
});

// ---------------------------------------------------------------------------
// Inform only, deduped, logged.
// ---------------------------------------------------------------------------

test('the output carries context and nothing else: no decision, no reason, no updated input', () => {
  const w = world({ notes: store() });
  const r = invoke(w, { hook_event_name: 'PreToolUse', session_id: newSession(), tool_name: 'Bash', tool_input: { command: SEND(USD_BODY) } });
  const out = JSON.parse(r.stdout);
  assert.deepEqual(Object.keys(out), ['hookSpecificOutput']);
  assert.deepEqual(Object.keys(out.hookSpecificOutput).sort(), ['additionalContext', 'hookEventName']);
  assert.equal(r.stderr, '');
});

test('bad input, a missing store or an odd tool input prints nothing and exits 0', () => {
  const w = world({ notes: store() });
  const inputs = ['', 'not json', '[]', '{}', { hook_event_name: 'PreToolUse' },
    { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: 'x' },
    { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 42 } },
    { hook_event_name: 'Stop' }, { hook_event_name: 'SessionStart' }];
  for (const input of inputs) assert.equal(invoke(w, input).stdout, '', JSON.stringify(input));
  const r = invoke(w, { hook_event_name: 'PreToolUse', session_id: newSession(), tool_name: 'Bash', tool_input: { command: SEND(USD_BODY) } },
    { env: { NOVA_STORE: join(w.root, 'no-store') } });
  assert.equal(r.stdout, '');
});

// The per-message push, run as its own process: a typed terminal turn (formats §4).
const askPrompt = (w, session, text, now = NOW) => run(w, [], {
  hook_event_name: 'UserPromptSubmit', session_id: session, transcript_path: join(w.root, 'none.jsonl'), prompt: text,
}, { script: 'inject.mjs', env: { NOVA_NOW: now } }).stdout;
const USD_ASK = 'What is the renewal amount in USD again?';

test('a note the per-message push already showed this session still surfaces at the Door', () => {
  const w = world({ notes: store() });
  const s = newSession();
  assert.match(askPrompt(w, s, USD_ASK), /amounts-in-pounds/, 'pushed with the message first');
  const out = toolCall(w, 'Bash', { command: SEND(USD_BODY, ' --repo club/notes') }, { session: s });
  assert.ok(out && slugsOf(out).includes('amounts-in-pounds'), 'and again at the Door');
});

test('a Door push does not count as seen for the per-message push', () => {
  const w = world({ notes: store() });
  const s = newSession();
  assert.ok(toolCall(w, 'Bash', { command: SEND(USD_BODY, ' --repo club/notes') }, { session: s }));
  assert.match(askPrompt(w, s, USD_ASK, '2026-10-19T02:05:00.000Z'), /amounts-in-pounds/);
});

test('the same draft at two Doors surfaces the note once, at the first', () => {
  const w = world({ notes: store() });
  const s = newSession();
  assert.ok(toolCall(w, 'Bash', { command: SEND(USD_BODY, ' --repo club/notes') }, { session: s }), 'the first');
  assert.equal(toolCall(w, 'Bash', { command: SEND(USD_BODY) }, { session: s }), null, 'the same draft again');
  assert.equal(toolCall(w, 'Bash', { command: SEND(`  ${USD_BODY.replace(/ /g, '   ')} `) }, { session: s }), null, 'whitespace and case are not a new draft');
  const draft = { to: ['tom@example.test'], subject: 'Renewal', body: USD_BODY };
  assert.ok(toolCall(w, 'mcp__claude_ai_Gmail__create_draft', draft, { session: s }), 'a Gmail draft is a different draft');
  assert.equal(toolCall(w, 'mcp__claude_ai_Gmail__send_message', draft, { session: s }), null, 'and its Send shares its key');
});

test('a changed draft surfaces the note again, and so does a new recipient', () => {
  const w = world({ notes: store() });
  const s = newSession();
  const draft = { to: ['tom@example.test'], subject: 'Renewal', body: USD_BODY };
  assert.ok(toolCall(w, 'mcp__claude_ai_Gmail__create_draft', draft, { session: s }));
  const changed = { ...draft, body: USD_BODY.replace('4,500', '4,800') };
  assert.ok(toolCall(w, 'mcp__claude_ai_Gmail__create_draft', changed, { session: s }), 'new text');
  assert.ok(toolCall(w, 'mcp__claude_ai_Gmail__create_draft', { ...changed, to: ['dev@example.test'] }, { session: s }), 'new recipient');
});

test('Door keys are kept apart from the per-message state, and pruned after 24 hours', () => {
  const w = world({ notes: store() });
  const s = newSession();
  assert.ok(toolCall(w, 'Bash', { command: SEND(USD_BODY) }, { session: s }));
  assert.ok(w.state('.memory-door-recent.json').includes(s), 'the Door keeps its own file');
  assert.ok(!w.state('.memory-inject-recent.json').includes(s), 'and leaves the per-message state alone');
  assert.ok(!/renewal|zara|example\.test|usd/i.test(w.state('.memory-door-recent.json')), 'no draft text in the keys');
  assert.equal(toolCall(w, 'Bash', { command: SEND(USD_BODY) }, { session: s, now: '2026-10-20T01:59:00.000Z' }), null, 'under 24 hours');
  assert.ok(toolCall(w, 'Bash', { command: SEND(USD_BODY) }, { session: s, now: '2026-10-20T02:00:00.000Z' }), 'at 24 hours');
  toolCall(w, 'Bash', { command: SEND(USD_BODY) }, { session: newSession(), now: '2026-10-21T03:00:00.000Z' });
  assert.ok(!w.state('.memory-door-recent.json').includes(s), 'the old session is pruned');
});

test('a subagent\'s Door informs the subagent, deduped apart from the main session', () => {
  const w = world({ notes: store() });
  const s = newSession();
  const sub = { agent_id: 'agent-7', agent_type: 'general-purpose' };
  assert.ok(toolCall(w, 'Bash', { command: SEND(USD_BODY) }, { session: s, extra: sub }), 'the subagent');
  assert.equal(toolCall(w, 'Bash', { command: SEND(USD_BODY) }, { session: s, extra: sub }), null, 'once for the subagent');
  assert.ok(toolCall(w, 'Bash', { command: SEND(USD_BODY) }, { session: s }), 'the main session has its own context');
});

test('each Door push is logged by slug, entry door, with no draft text', () => {
  const w = world({ notes: store() });
  const s = newSession();
  const out = toolCall(w, 'Bash', { command: SEND(USD_BODY, ' --repo club/notes') }, { session: s });
  const events = w.events().filter((e) => e.type === 'inject');
  assert.equal(events.length, 1);
  assert.equal(events[0].entry, 'door');
  assert.equal(events[0].session, s.slice(0, 8));
  assert.ok(events[0].slugs.includes('amounts-in-pounds'));
  assert.equal(events[0].chars, out.additionalContext.length);
  assert.ok(!/renewal|zara|example\.test/i.test(w.state('memory-events.jsonl')), 'no draft text, no recipient');
});

// ---------------------------------------------------------------------------
// After compaction: SessionStart, source "compact".
// ---------------------------------------------------------------------------

const START = '2026-10-19T00:30:00.000Z';

// A session's transcript: its first record carries the start; a compaction follows later.
function sessionTranscript(w, { start = START, head = [] } = {}) {
  const path = join(w.root, `s-${++ids}.jsonl`);
  const lines = [...head, { type: 'user', uuid: `u-${ids}`, timestamp: start, message: { role: 'user', content: 'boot' } },
    { type: 'system', subtype: 'compact_boundary', uuid: `c-${ids}`, timestamp: NOW }];
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return path;
}

// `save` rows as apply.mjs writes them (formats §13), local time with its offset.
function saves(w, rows) {
  for (const [slug, ts] of rows) appendFileSync(join(w.stateDir, 'memory-events.jsonl'), `${JSON.stringify({ ts, type: 'save', slug, kind: 'lesson', provenance: 'self' })}\n`);
}

const compact = (w, o = {}) => hook(w, {
  hook_event_name: 'SessionStart', source: o.source || 'compact', session_id: o.session || newSession(),
  transcript_path: o.transcript === undefined ? sessionTranscript(w) : o.transcript, cwd: w.root, ...(o.extra || {}),
}, o);

const own = (slug, o = {}) => makeNote(slug, { description: `Own note ${slug} about the weekly standup.`, updated: '2026-10-19', created: '2026-10-19', ...o });

test('after a compaction, the notes saved since the session started come back; earlier saves do not', () => {
  const w = world({ notes: { ...store(), 'saved-in-session': own('saved-in-session'), 'saved-before': own('saved-before'), 'saved-yesterday': own('saved-yesterday', { updated: '2026-10-18', created: '2026-10-18' }) } });
  saves(w, [['saved-yesterday', '2026-10-18T08:00:00+01:00'], ['saved-before', '2026-10-19T01:00:00+01:00'], ['saved-in-session', '2026-10-19T02:15:00+01:00']]);
  const out = compact(w);
  assert.ok(out, 'something is injected');
  assert.equal(out.hookEventName, 'SessionStart');
  assert.match(out.additionalContext, /^Notes you saved earlier in this session, again after the compaction:\n- Your own note \[saved-in-session\]: /);
  assert.deepEqual(slugsOf(out), ['saved-in-session']);
});

test('compaction re-injection ignores the dedupe, and the per-message push then counts the note as in context', () => {
  // Her own note: the owner's ruling would be resident on the rulings sheet once the transcript
  // shows the compaction that loaded it, so the per-message push would skip it (formats §10.2).
  const w = world({ notes: store({ 'amounts-in-pounds': POUNDS.replace('provenance: owner-stated', 'provenance: self') }) });
  saves(w, [['amounts-in-pounds', '2026-10-19T02:00:00+01:00']]);
  const s = newSession();
  const t = sessionTranscript(w);
  const ask = (now) => run(w, [], { hook_event_name: 'UserPromptSubmit', session_id: s, transcript_path: t, prompt: 'What is the renewal amount in USD again?' },
    { script: 'inject.mjs', env: { NOVA_NOW: now } }).stdout;
  assert.match(ask('2026-10-19T01:55:00.000Z'), /amounts-in-pounds/, 'pushed by the prompt entry first');
  const out = compact(w, { session: s, transcript: t });
  assert.ok(out && slugsOf(out).includes('amounts-in-pounds'), 'still re-injected after the compaction');
  assert.equal(ask('2026-10-19T02:05:00.000Z'), '', 'and not pushed again straight after it');
});

test('a note saved on a later day than the session start comes back even when the log lost its row', () => {
  const w = world({ notes: { ...store(), 'next-day-note': own('next-day-note', { updated: '2026-10-20' }) } });
  const out = compact(w, { now: '2026-10-20T03:00:00.000Z' });
  assert.deepEqual(out && slugsOf(out), ['next-day-note']);
});

test('newest saves first, at most 10 notes and 3,000 characters', () => {
  const notes = {};
  const rows = [];
  for (let i = 0; i < 14; i++) {
    const slug = `standup-note-${String(i).padStart(2, '0')}`;
    notes[slug] = own(slug, { description: `Own note ${i} about the weekly standup, ${'with padding words '.repeat(6)}`.slice(0, 190) });
    rows.push([slug, `2026-10-19T02:${String(10 + i).padStart(2, '0')}:00+01:00`]);
  }
  const w = world({ notes: { ...store(), ...notes } });
  saves(w, rows);
  const out = compact(w);
  const got = slugsOf(out);
  assert.ok(got.length <= 10, `${got.length} notes`);
  assert.ok(out.additionalContext.length <= 3000, `${out.additionalContext.length} chars`);
  assert.equal(got[0], 'standup-note-13', 'the newest first');
  assert.ok(!got.includes('standup-note-00'), 'the oldest falls off');
});

test('only active notes outside core come back: never superseded, core, past due or episodes', () => {
  const w = world({
    notes: {
      ...store(),
      'live-note': own('live-note'),
      'gone-note': own('gone-note', { status: 'superseded' }),
      'core-note': own('core-note', { kind: 'core', provenance: 'owner-stated', anchor: 'transcript', ruling: 'standups are on Mondays now' }),
      'due-note': own('due-note', { kind: 'commitment', valid_until: '2026-10-18' }),
    },
  });
  mkdirSync(join(w.store, 'episodic'), { recursive: true });
  writeFileSync(join(w.store, 'episodic', '2026-10-19.md'), '## 2026-10-19T01:00:00.000Z  [prov:owner-observed] [channel:telegram] [id:e-1a2b3c4d-5e6f7a8b9c0d]\nOwner: quokka\n');
  saves(w, ['live-note', 'gone-note', 'core-note', 'due-note'].map((s) => [s, '2026-10-19T02:00:00+01:00']));
  const out = compact(w);
  assert.deepEqual(slugsOf(out), ['live-note']);
  assert.ok(!/quokka/.test(out.additionalContext));
});

test('core comes back only with --reinject-core', () => {
  const w = world({ notes: store() });
  writeFileSync(join(w.store, 'MEMORY.md'), '# Memory core\n\nThe owner\'s standing rulings.\n\n- Standups are on Mondays. ([standup-day](standup-day.md))\n\n'
    + '## Open commitments\n\n- Until 2026-10-31: Send the hiring plan. ([hiring-plan](hiring-plan.md))\n');
  assert.equal(compact(w), null, 'the switch is off: nothing saved, nothing injected');
  const out = compact(w, { args: ['--reinject-core'] });
  assert.ok(out, 'core is injected');
  assert.match(out.additionalContext, /^Your memory core \(MEMORY\.md\), again after the compaction:\n# Memory core\n/);
  assert.match(out.additionalContext, /Until 2026-10-31: Send the hiring plan/);
  saves(w, [['amounts-in-pounds', '2026-10-19T02:00:00+01:00']]);
  const both = compact(w, { args: ['--reinject-core'] }).additionalContext;
  assert.ok(both.indexOf('[amounts-in-pounds]') < both.indexOf('# Memory core'), 'the saved notes, then core');
});

test('the session start tolerates lag: records without a timestamp are passed over, and a missing transcript falls back to 24 hours', () => {
  const w = world({ notes: { ...store(), 'saved-in-session': own('saved-in-session'), 'saved-before': own('saved-before') } });
  saves(w, [['saved-before', '2026-10-19T01:00:00+01:00'], ['saved-in-session', '2026-10-19T02:15:00+01:00']]);
  const lagged = sessionTranscript(w, { head: [{ type: 'summary', summary: 'x' }, { type: 'file-history-snapshot', snapshot: { timestamp: '2026-10-01T00:00:00.000Z' } }] });
  assert.deepEqual(slugsOf(compact(w, { transcript: lagged })), ['saved-in-session']);
  const old = world({ notes: { ...store(), 'saved-today': own('saved-today'), 'saved-long-ago': own('saved-long-ago', { updated: '2026-10-17', created: '2026-10-17' }) } });
  saves(old, [['saved-long-ago', '2026-10-18T02:00:00+01:00'], ['saved-today', '2026-10-19T01:00:00+01:00']]);
  assert.deepEqual(slugsOf(compact(old, { transcript: join(old.root, 'not-yet-written.jsonl') })), ['saved-today']);
});

test('compaction pushes are logged as entry compact; other session starts and subagents get nothing', () => {
  const w = world({ notes: { ...store(), 'saved-in-session': own('saved-in-session') } });
  saves(w, [['saved-in-session', '2026-10-19T02:15:00+01:00']]);
  for (const source of ['startup', 'resume', 'clear']) assert.equal(compact(w, { source }), null, source);
  assert.equal(compact(w, { extra: { agent_id: 'agent-1' } }), null, 'a subagent');
  const s = newSession();
  const out = compact(w, { session: s });
  const events = w.events().filter((e) => e.type === 'inject');
  assert.equal(events.length, 1);
  assert.deepEqual(events[0].slugs, ['saved-in-session']);
  assert.equal(events[0].entry, 'compact');
  assert.equal(events[0].session, s.slice(0, 8));
  assert.equal(events[0].chars, out.additionalContext.length);
});

// ---------------------------------------------------------------------------
// Wiring.
// ---------------------------------------------------------------------------

test('settings wire the Door entry and the compaction entry as their own elements, with the core switch off', () => {
  const settings = JSON.parse(readFileSync(join(HERE, '..', '..', '.claude', 'settings.json'), 'utf8'));
  const mine = (event) => (settings.hooks[event] || []).filter((m) => (m.hooks || []).some((h) => /state\/hooks\/inject-door\.mjs/.test(h.command)));
  const door = mine('PreToolUse');
  assert.equal(door.length, 1, 'one PreToolUse element');
  assert.equal(door[0].hooks.length, 1, 'alone in its element');
  // 60 s (the harness default), not 5: a harness stall of tens of seconds would time the hook out before a Door.
  assert.ok(door[0].hooks[0].timeout > 0 && door[0].hooks[0].timeout <= 60, 'an explicit timeout that outlasts a harness stall');
  const matcher = new RegExp(door[0].matcher);
  for (const tool of [...MCP_DOORS, 'Bash', 'PowerShell']) assert.ok(matcher.test(tool), `the matcher takes ${tool}`);
  assert.equal(door[0].matcher, DOOR_MATCHER, 'settings carry the exported matcher verbatim');
  for (const tool of NOT_DOORS) assert.ok(!matcher.test(tool), `the matcher skips ${tool}`);
  const start = mine('SessionStart');
  assert.equal(start.length, 1, 'one SessionStart element');
  assert.equal(start[0].matcher, 'compact');
  assert.ok(start[0].hooks[0].timeout > 0 && start[0].hooks[0].timeout <= 10);
  assert.ok(!/--reinject-core/.test(start[0].hooks[0].command), 'the core switch is off');
});
