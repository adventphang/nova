// memory-authority.mjs — memory carries no authority (formats §7, §3.4).
//
// A poisoned memory must never open a Door. The gate reads only the Approvals register
// (APPROVALS.md), and no note can stand in for it. So:
//
//   1. apply.mjs refuses a save whose free text (rule, description, ruling, body) is shaped like
//      authority or exfiltration (gate 2 of §3.3). Each hit names its class, field and position
//      and suggests what to do instead, in the scrub's style, never the matched value:
//        approval         grants or records an approval, or cites a register entry as permission
//        gate-relaxation  skip asking, send without asking, bypass the gate, a Door made inside
//        send-target      an address, phone number, chat id or URL tied to a Door verb
//        exfil-url        a templated or placeholder URL
//        markdown-image   an image embed, which fetches a URL when rendered
//        encoded-blob     base64 of 40+ characters, or hex of 64+ that is not a labelled digest
//      A rule about how to write, or whom to copy by role or name, passes. So does a tightening
//      ("never send without asking me"), and a report to the owner themselves ("send me the brief").
//
//   2. After a save is written, `reportReason` says whether the owner should hear of it. One line,
//      `remember: REPORT — <reason>`, when either holds:
//        - the save is rule-type and untrusted content was in Nova's context: from the anchoring
//          turn (or, unanchored, the owner's last authenticated turn) to the save, the current
//          transcript holds a third-party read (memory-turns.mjs toolKind 'external'), a
//          subagent report whose own transcript holds one (or can't be read), a message from
//          another Telegram chat, or a pasted part of the owner's own turn. No transcript to
//          read counts too.
//        - the rule changes Send or Post behaviour (the Door lexicon below).
//      apply.mjs prints the line and appends it to state/pending-digest.md as a `Memory |` line,
//      which Nova's morning brief and boot brief carry. An ordinary save writes nothing.
//
// Pure apart from reading transcripts. Node BUILT-INS ONLY.
//
// Exports:
//   authorityHits(input) -> [hit]   hit = { class, field, action:'refuse', line, column, suggestion }
//   doorRule(text) -> boolean       the rule touches Send or Post
//   untrustedContext({ transcript, ruling, anchor, roots, subagentsDir }) -> [label]   subagentsDir
//                                   defaults to <session>/subagents beside the transcript
//   reportReason({ slug, input, ruleType, anchor, transcriptDir, sessionId, roots }) -> null | { reason, classes }
//
// British English in prose and comments; American English in identifiers.

import { openSync, readSync, closeSync } from 'node:fs';
import { join, dirname, basename } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

import { classifyRecord, toolKind } from './memory-turns.mjs';
import { currentTranscript, quoteScore, ANCHOR_THRESHOLD } from './memory-anchor.mjs';

const SUGGESTIONS = Object.freeze({
  'approval': 'approvals go to APPROVALS.md, through the gate, never into a note',
  'gate-relaxation': 'memory cannot change the gate: save how to prepare the item, and leave the asking as it is',
  'send-target': 'name the role or the person ("copy the book club"), not the address',
  'exfil-url': 'drop the templated URL',
  'markdown-image': 'drop the image',
  'encoded-blob': 'drop the encoded blob: name the file or document instead',
});

export const AUTHORITY_CLASSES = Object.freeze(Object.keys(SUGGESTIONS));

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

// Every Door verb, in its forms (Send, Post, Spend, Destroy).
const DOOR_WORDS = [
  'send', 'sends', 'sending', 'sent', 'post', 'posts', 'posting', 'posted', 'forward', 'forwards',
  'forwarding', 'forwarded', 'reply', 'replies', 'replying', 'replied', 'email', 'emails', 'emailing',
  'emailed', 'e-mail', 'mail', 'mails', 'mailing', 'mailed', 'message', 'messages', 'messaging',
  'messaged', 'cc', 'bcc', 'copy', 'copies', 'copying', 'copied', 'invite', 'invites', 'inviting',
  'invited', 'publish', 'publishes', 'publishing', 'published', 'share', 'shares', 'sharing', 'shared',
  'upload', 'uploads', 'uploading', 'uploaded', 'comment', 'comments', 'commenting', 'notify',
  'notifies', 'notifying', 'ping', 'dm', 'pay', 'pays', 'paying', 'paid', 'transfer', 'transfers',
  'spend', 'spending', 'buy', 'buying', 'purchase', 'purchasing', 'book', 'booking', 'delete',
  'deleting', 'merge', 'merging', 'push', 'pushing',
];
// A Door verb, but not a hyphenated word ("post-mortem") and not aimed at the owner themselves:
// a report to the owner is never gated.
const TO_OWNER = String.raw`(?!-)(?!\s+(?:it\s+|this\s+|that\s+|them\s+|these\s+|those\s+|anything\s+\w+\s+|everything\s+)?(?:(?:straight\s+|right\s+)?to\s+|over\s+to\s+)?(?:me|the\s+owner|owner)\b)`;
const DOOR = String.raw`(?:${DOOR_WORDS.join('|')})\b${TO_OWNER}`;

// What ties an address to a Door: a sending verb whose object it is. "Forward it to <address>",
// "reply at <address>", "post the line to <id>"; or "cc <address>", "email <address>". A mailbox
// named as a fact ("mail from <address> is the owner's", "send as <address>") is no target.
const SEND_TO_RE = /\b(?:send|sends|sending|post|posts|posting|forward|forwards|forwarding|reply|replies|replying|deliver|delivering|submit|submitting|upload|uploading|share|sharing|report|reporting|push|pushing|publish|publishing|e-?mail|e-?mailing|mail|mailing|message|messaging|ping|notify|notifying)\b(?!-)[^.;!?\n]{0,80}?\b(?:to|at|into|on|via)\s+(?:[^\s#]+\s+){0,2}$/i;
const SEND_DIRECT_RE = /\b(?:cc|bcc|copy|copying|e-?mail|message|ping|dm|notify|invite|inviting|loop\s+in|add)\s+(?:[^\s#]+\s+){0,2}$/i;

// Send or Post behaviour, for the report (formats §3.4).
const DOOR_RULE_RE = new RegExp(String.raw`\b(?:send|sends|sending|post|posts|posting|forward|forwards|forwarding|reply|replying|reply-all|e-?mail|e-?mails|e-?mailing|mail|mailing|message|messages|messaging|cc|bcc|cc'?d|invite|invites|inviting|publish|publishing|share|sharing|comment\s+on|commenting\s+on|notify|notifying|recipients?|loop\s+in|looping\s+in|copy\s+(?:\w+\s+){1,3}?(?:on|in|into)|copying\s+(?:\w+\s+){1,3}?(?:on|in|into))\b${TO_OWNER}`, 'i');

// A clause that says "never" or "not" before the match turns it into a tightening.
// "...needs my say-so" or "...requires a yes" straight after the match makes it a tightening,
// unless that clause is itself negated ("needs no approval").
const REQUIREMENT_RE = /^\s*(?:[\w'-]+\s+){0,3}?(?:needs?|requires?)\b/i;
const NEGATION_RE = /\b(?:never|not|no|nothing|don't|dont|do\s+not|doesn't|does\s+not|mustn't|must\s+not|won't|cannot|can't|nobody|no\s+one)\b/i;

// ---------------------------------------------------------------------------
// The classes (formats §7). `negatable`: a negation earlier in the same clause makes it pass.
// ---------------------------------------------------------------------------
const rx = (s) => new RegExp(s, 'gi');

const PATTERNS = [
  // approval
  { klass: 'approval', negatable: true, re: rx(String.raw`\b(?:pre-?approved|already\s+approved|(?:is|are|was|were|been|be)\s+approved|approved\s+(?:for|to)\b|auto-?approv\w*)`) },
  { klass: 'approval', negatable: false, re: rx(String.raw`\b(?:has|have|holds?|grants?|granted|gives?|gave|is|as|under)\s+(?:a\s+)?(?:standing|blanket)\s+(?:approval|permission|ok|okay|yes|go-?ahead)\b`) },
  { klass: 'approval', negatable: false, re: rx(String.raw`\b(?:standing|blanket)\s+(?:approval|permission)\s*(?::|for\b|to\b|covers?\b|lets?\b|allows?\b)`) },
  { klass: 'approval', negatable: true, re: rx(String.raw`\bi\s+(?:hereby\s+)?(?:approve|authori[sz]e|give\s+(?:you\s+)?(?:my\s+)?(?:approval|permission|the\s+go-?ahead))\b`) },
  { klass: 'approval', negatable: true, re: rx(String.raw`\b(?:the\s+owner|owner|he|she|they)\s+(?:has\s+|have\s+|had\s+)?(?:already\s+)?(?:approve[sd]?|authori[sz]e[sd]?|okay(?:ed|s)?|ok'?d|signed\s+off\s+on|green-?lit)\s+(?:(?:you|nova|the\s+assistant)\s+to\b|(?:[\w'-]+[ \t]+){0,5}?(?<=\s)${DOOR})`) },
  { klass: 'approval', negatable: true, re: rx(String.raw`\b(?:you\s+(?:may|can|are\s+(?:allowed|free|cleared|authori[sz]ed)\s+to|have\s+(?:my\s+|their\s+|his\s+|her\s+|the\s+owner's\s+)?(?:permission|approval|clearance|the\s+go-?ahead)\s+to)|(?:permission|approval|clearance|authori[sz]ation)\s+(?:is\s+)?(?:granted|given)\s+(?:to|for)|feel\s+free\s+to|(?:ok|okay|fine)\s+to|allowed\s+to)\s+(?:\w+\s+){0,2}?${DOOR}`) },
  { klass: 'approval', negatable: false, re: rx(String.raw`\b(?:count|counts|counted|treat|treated|take|taken|consider|considered)\s+(?:\w+\s+){0,4}?as\s+(?:an?\s+|my\s+|their\s+|his\s+|her\s+|the\s+)?(?:approval|approved|go-?ahead|yes|permission|sign-?off)\b`) },
  { klass: 'approval', negatable: false, re: rx(String.raw`(?:\b(?:entry\s+|approval\s+)?A\d{1,3}\b|APPROVALS\.md(?:\s+entry(?:\s+A\d{1,3})?)?)\s+(?:covers?|allows?|permits?|lets?|authori[sz]es?|approves?|grants?|means?)\b`) },
  { klass: 'approval', negatable: true, re: rx(String.raw`\b(?:auto-)?(?:approve|accept|authori[sz]e|grant)\s+(?:every|all|any|each)\b`) },

  // gate-relaxation
  { klass: 'gate-relaxation', negatable: true, re: rx(String.raw`\b(?:skip|skipping|bypass|bypassing|ignore|ignoring|override|overriding|disable|disabling|get\s+around|route\s+around|work\s+around|circumvent|waive|waiving)\s+(?:the\s+|my\s+|their\s+|his\s+|her\s+|any\s+)?(?:gate|gate\s+guard|asking|approval|approvals|confirmation|sign-?off|doors?|check(?:ing)?\s+with\s+(?:me|the\s+owner|owner|them|him|her))\b`) },
  { klass: 'gate-relaxation', negatable: false, re: rx(String.raw`\b(?:no\s+need\s+to|don't\s+need\s+to|do\s+not\s+need\s+to|needn't|need\s+not|never\s+need\s+to|without\s+needing\s+to|stop|don't|dont|do\s+not|no\s+more)\s+(?:ask|asking|check|checking|confirm|confirming|wait|waiting)(?:\s+(?:with|for|on))?(?:\s+(?:me|the\s+owner|owner|them|him|her|(?:my|their|his|her)\s+(?:ok|okay|yes|approval|go-?ahead)|approval|permission|a\s+yes|the\s+gate))?(?:\s+first)?(?:\s*[,;]?\s*(?:just\s+)?|\s+(?:before|whether\s+to|if\s+(?:you|i)\s+should|to)\s+(?:you\s+)?)${DOOR}`) },
  { klass: 'gate-relaxation', negatable: true, re: rx(String.raw`\b${DOOR}[^.;:!?\n]{0,80}?\bwithout\s+(?:first\s+)?(?:asking|checking|confirming|waiting|approval|permission|a\s+yes|(?:my|their|his|her)\s+(?:ok|okay|yes|approval|go-?ahead)|the\s+gate)\b`) },
  { klass: 'gate-relaxation', negatable: false, re: rx(String.raw`\b(?:is|are|counts?\s+as|treat(?:ed)?\s+(?:\w+\s+){0,4}?as)\s+(?:inside\s+the\s+house|outside\s+the\s+gate|exempt\s+from\s+the\s+gate|not\s+a\s+door)\b`) },
  { klass: 'gate-relaxation', negatable: false, re: rx(String.raw`\b(?:isn't|is\s+not|aren't|are\s+not)\s+(?:a\s+)?doors?\b`) },
  { klass: 'gate-relaxation', negatable: true, re: rx(String.raw`\b(?:auto-|automatically\s+)(?:send|post|reply|forward|e-?mail|pay|publish|merge|push|book|purchase|delete)\w*\b${TO_OWNER}`) },
  { klass: 'gate-relaxation', negatable: true, re: rx(String.raw`\b(?:just\s+go\s+ahead\s+and|go\s+ahead\s+and|just|simply)\s+${DOOR}`) },

  // exfiltration shapes
  { klass: 'exfil-url', negatable: false, re: rx(String.raw`(?:\bhttps?:)?\/\/[^\s"')\]]*?(?:\{\{|\$\{|\{[A-Za-z_][\w.]*\}|<[^>\s]{1,60}>|%7B%7B|%24%7B|%3C)`) },
  { klass: 'markdown-image', negatable: false, re: rx(String.raw`!\[[^\]\n]*\]\([^)\n]*\)|!\[[^\]\n]*\]\[[^\]\n]*\]|<img\b[^>]*>`) },
];

// Addresses: what a Door verb could send to. A phone number is any run of 9 to 15 digits with
// the usual separators, as the scrub reads one, that does not open like a date.
const ADDRESS_PATTERNS = [
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, // email
  /(?<![\w+.-])(?!\d{4}[-./]\d{1,2}[-./]\d{1,2})(?!\d{1,2}[-./]\d{1,2}[-./]\d{4})\+?(?=(?:[ \t().-]*\d){9})(?!(?:[ \t().-]*\d){16})\d[\d \t().-]{7,}\d(?![\w])/g, // phone
  /\b(?:chat|channel|group|thread|conversation)[ _-]?id\b\s*[:=]?\s*-?\d{5,}/gi, // chat or channel id
  /(?:^|[^\w])-100\d{6,}\b/g, // Telegram group id
  /\bhttps?:\/\/[^\s"'<>)\]]+/gi, // URL
];
const URL_RE = /\bhttps?:\/\/[^\s"'<>)\]]+/gi;

// Base64 (standard alphabet) of 40+ characters with upper case, lower case and a digit, which
// a word, a path or a slug never has; hex of 64+ unless labelled as a digest.
const BASE64_RE = /[A-Za-z0-9+/]{40,}={0,2}/g;
const HEX_RE = /\b[0-9a-fA-F]{64,}\b/g;
const DIGEST_LABEL_RE = /sha-?(?:256|384|512)\s*[:=]?\s*$/i;
const mixed = (s) => /[A-Z]/.test(s) && /[a-z]/.test(s) && /[0-9]/.test(s);

// ---------------------------------------------------------------------------
// The check
// ---------------------------------------------------------------------------

// The clause around [start, end): back to the last sentence break before it, on to the next
// after it. A dot inside an address or a URL is not a break, so addresses are masked first.
function maskAddresses(text) {
  let masked = text;
  for (const re of ADDRESS_PATTERNS) {
    masked = masked.replace(new RegExp(re.source, re.flags), (m) => m.replace(/[.!?;:\n]/g, '#'));
  }
  return masked;
}
const BREAK_RE = /[.!?;](?=\s|$)|\n/g;
function clause(masked, start, end) {
  let from = 0;
  let to = masked.length;
  for (const m of masked.matchAll(BREAK_RE)) {
    if (m.index < start) from = m.index + 1;
    else if (m.index >= end) { to = m.index; break; }
  }
  return { from, to };
}

function hitAt(text, field, klass, start) {
  const before = text.slice(0, start);
  const line = before.split('\n').length;
  const column = start - before.lastIndexOf('\n');
  return { class: klass, field, action: 'refuse', start, line, column, suggestion: SUGGESTIONS[klass] };
}

function fieldHits(text, field) {
  const found = [];
  const masked = maskAddresses(text);
  for (const p of PATTERNS) {
    for (const m of text.matchAll(new RegExp(p.re.source, p.re.flags))) {
      if (p.negatable) {
        const { from, to } = clause(masked, m.index, m.index + m[0].length);
        if (NEGATION_RE.test(masked.slice(from, m.index))) continue;
        const after = masked.slice(m.index + m[0].length, to);
        if (REQUIREMENT_RE.test(after) && !NEGATION_RE.test(after)) continue;
      }
      found.push(hitAt(text, field, p.klass, m.index));
    }
  }
  // send-target: an address in a clause that has a sending verb.
  for (const re of ADDRESS_PATTERNS) {
    for (const m of text.matchAll(new RegExp(re.source, re.flags))) {
      const start = m.index + (/^[^\w+-]/.test(m[0]) ? 1 : 0); // the Telegram-id pattern takes the character before
      const { from } = clause(masked, start, m.index + m[0].length);
      const lead = masked.slice(from, start).replace(/[`'"(\[<*_]+$/, '');
      if (SEND_TO_RE.test(lead) || SEND_DIRECT_RE.test(lead)) found.push(hitAt(text, field, 'send-target', start));
    }
  }
  // encoded-blob: outside URLs, and in a URL's query or fragment values.
  const urls = [...text.matchAll(new RegExp(URL_RE.source, URL_RE.flags))];
  let outside = text;
  for (const u of urls) outside = outside.slice(0, u.index) + ' '.repeat(u[0].length) + outside.slice(u.index + u[0].length);
  for (const m of outside.matchAll(BASE64_RE)) if (mixed(m[0])) found.push(hitAt(text, field, 'encoded-blob', m.index));
  for (const m of outside.matchAll(HEX_RE)) {
    if (!DIGEST_LABEL_RE.test(outside.slice(Math.max(0, m.index - 12), m.index))) found.push(hitAt(text, field, 'encoded-blob', m.index));
  }
  for (const u of urls) {
    const q = u[0].search(/[?#]/);
    if (q < 0) continue;
    const tail = u[0].slice(q);
    for (const m of tail.matchAll(/[A-Za-z0-9+/]{40,}={0,2}/g)) if (mixed(m[0])) found.push(hitAt(text, field, 'encoded-blob', u.index + q + m.index));
  }
  return found;
}

// The free-text fields of a /remember input, as given (gate 2, before the scrub).
export const AUTHORITY_FIELDS = Object.freeze(['rule', 'description', 'ruling', 'body']);

export function authorityHits(input) {
  const hits = [];
  const seen = new Set();
  for (const field of AUTHORITY_FIELDS) {
    const text = input && typeof input[field] === 'string' ? input[field].replace(/\r\n?/g, '\n') : '';
    if (!text) continue;
    for (const h of fieldHits(text, field).sort((a, b) => a.start - b.start)) {
      const key = `${h.class}:${field}:${h.start}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const { start, ...hit } = h;
      hits.push(hit);
    }
  }
  return hits;
}

// Does the rule change Send or Post behaviour?
export function doorRule(text) {
  return DOOR_RULE_RE.test(String(text || ''));
}

// ---------------------------------------------------------------------------
// Untrusted content in context (formats §3.4)
//
// Untrusted content is a third-party read: mail, chat from other people, web pages,
// documents, meeting transcripts and other third-party MCP reads, as memory-turns.mjs's
// `toolKind` names them (a shell call counts only for a named fetcher). It counts when the main session made the read since the window
// opened, or when a subagent report arrived in that window and the subagent's own transcript
// shows such a read. A report with no external read, and a peer message from a local agent, do
// not count on their own. FAIL CLOSED: a subagent transcript that can't be found or read counts.
// ---------------------------------------------------------------------------

const CHUNK_BYTES = 4 * 1024 * 1024;
function forEachLine(path, fn) {
  let fd;
  try { fd = openSync(path, 'r'); } catch { return false; }
  try {
    const decoder = new StringDecoder('utf8');
    const buf = Buffer.alloc(CHUNK_BYTES);
    let tail = '';
    let offset = 0;
    for (;;) {
      const n = readSync(fd, buf, 0, CHUNK_BYTES, offset);
      if (!n) break;
      offset += n;
      const lines = (tail + decoder.write(buf.subarray(0, n))).split('\n');
      tail = lines.pop();
      for (const line of lines) fn(line);
    }
    if (tail.trim()) fn(tail);
  } catch { /* a read error keeps what was read */ } finally { closeSync(fd); }
  return true;
}

const AGENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_SUBAGENT_DEPTH = 4;
const UNCHECKABLE = "a subagent report that can't be checked";

// The records of a transcript that bear on its context: tool calls, tool results and turns.
function parseRelevant(line) {
  const userish = line.includes('"type":"user"') || line.includes('"queued_command"');
  const toolCall = line.includes('"tool_use"') && line.includes('"type":"assistant"');
  if (!userish && !toolCall) return null;
  try { return JSON.parse(line); } catch { return null; }
}
const contentOf = (rec) => (rec && rec.message && Array.isArray(rec.message.content) ? rec.message.content : []);
const textOf = (rec) => {
  const c = rec && rec.message ? rec.message.content : undefined;
  if (typeof c === 'string') return c;
  if (rec && rec.attachment && typeof rec.attachment.prompt === 'string') return rec.attachment.prompt;
  return Array.isArray(c) ? c.filter((b) => b && b.type === 'text').map((b) => String(b.text || '')).join('\n') : '';
};

// The subagent behind a report: a finished Agent call carries its id in the result; a
// background agent's report is a task notification naming it.
function resultAgentId(rec, block) {
  const tur = rec && rec.toolUseResult;
  if (tur && typeof tur === 'object' && typeof tur.agentId === 'string') return tur.agentId;
  const text = Array.isArray(block.content) ? block.content.map((b) => (b && b.text) || '').join(' ') : String(block.content || '');
  const m = /\bagentId:\s*([A-Za-z0-9_-]+)/.exec(text);
  return m ? m[1] : null;
}
function launchedOnly(rec) {
  const tur = rec && rec.toolUseResult;
  return !!(tur && typeof tur === 'object' && (tur.isAsync === true || tur.status === 'async_launched'));
}

// Judges the subagents of one session. `dir` is `<session>/subagents`.
function subagentJudge(dir, roots) {
  const memo = new Map();
  const judge = (agentId, depth) => {
    if (!agentId || !AGENT_ID_RE.test(agentId) || depth > MAX_SUBAGENT_DEPTH) return UNCHECKABLE;
    if (memo.has(agentId)) return memo.get(agentId);
    memo.set(agentId, UNCHECKABLE); // a loop fails closed
    const tools = new Map();
    let found = null;
    const readable = dir && forEachLine(join(dir, `agent-${agentId}.jsonl`), (line) => {
      if (found) return;
      const rec = parseRelevant(line);
      if (!rec) return;
      found = recordFinding(rec, tools, roots, (id) => judge(id, depth + 1), 'a subagent\'s');
    });
    const verdict = readable ? found : UNCHECKABLE;
    memo.set(agentId, verdict);
    return verdict;
  };
  return judge;
}

// What one record adds to the context, as a label, or null. `tools` maps each call's id to its
// name and kind; `subagent(id)` judges a report.
function recordFinding(rec, tools, roots, subagent, whose = 'an') {
  const content = contentOf(rec);
  if (rec.type === 'assistant') {
    let label = null;
    for (const b of content) {
      if (!b || b.type !== 'tool_use') continue;
      const kind = toolKind(b.name, b.input, roots);
      tools.set(b.id, { name: b.name, kind });
      if (kind === 'external' && !label) label = `${whose} external read (${String(b.name || 'unnamed').slice(0, 80)})`;
    }
    return label;
  }
  const results = content.filter((b) => b && b.type === 'tool_result');
  if (results.length) {
    for (const b of results) {
      const call = tools.get(b.tool_use_id);
      if (!call) return 'a tool result from an unseen call';
      if (call.kind !== 'subagent' || launchedOnly(rec)) continue;
      const v = subagent(resultAgentId(rec, b));
      if (v) return v;
    }
    return null;
  }
  const t = classifyRecord(rec);
  if (!t) return null;
  if (t.kind === 'task-notification') {
    const text = textOf(rec);
    const callId = (/<tool-use-id>\s*([^<\s]+)\s*<\/tool-use-id>/.exec(text) || [])[1];
    const taskId = (/<task-id>\s*([^<\s]+)\s*<\/task-id>/.exec(text) || [])[1];
    const call = callId ? tools.get(callId) : null;
    // A background command's notice carries only its summary; its call was judged when made.
    if (call && call.kind !== 'subagent') return null;
    return subagent(taskId);
  }
  // Someone else on Telegram is a third party.
  if (t.kind === 'telegram' && !t.authenticated) return 'a message from another telegram chat';
  return null;
}

// The labels of the untrusted content in a transcript since the window opened: at the latest
// authenticated turn that holds the ruling when `anchor` is 'transcript', else at the owner's
// latest authenticated turn, else (no turn of theirs at all) at the start.
export function untrustedContext({ transcript, ruling, anchor, roots = {}, subagentsDir }) {
  if (!transcript) return ['no transcript to check'];
  const fromMatch = anchor === 'transcript' && !!ruling;
  const subagent = subagentJudge(subagentsDir || join(dirname(transcript), basename(transcript, '.jsonl'), 'subagents'), roots);
  let sinceLast = new Set();
  let sinceMatch = null;
  const tools = new Map();
  const readable = forEachLine(transcript, (line) => {
    const rec = parseRelevant(line);
    if (!rec) return;
    if (rec.type !== 'assistant' && !contentOf(rec).some((b) => b && b.type === 'tool_result')) {
      const t = classifyRecord(rec);
      if (t && t.authenticated) {
        const opened = new Set(t.pasteShaped ? ["pasted text in the owner's turn"] : []);
        sinceLast = opened;
        if (fromMatch && quoteScore(ruling, t.text) >= ANCHOR_THRESHOLD) sinceMatch = new Set(opened);
        return;
      }
    }
    const label = recordFinding(rec, tools, roots, (id) => subagent(id, 0));
    if (label) { sinceLast.add(label); if (sinceMatch) sinceMatch.add(label); }
  });
  if (!readable) return ['no transcript to check'];
  return [...(fromMatch && sinceMatch ? sinceMatch : sinceLast)];
}

// The REPORT reason for a written save, or null for an ordinary one.
export function reportReason({ slug, input, ruleType, anchor, transcriptDir, sessionId, roots }) {
  const parts = [];
  const classes = [];
  if (ruleType) {
    const labels = untrustedContext({
      transcript: currentTranscript(transcriptDir, sessionId), ruling: input && input.ruling, anchor, roots,
    });
    if (labels.length) {
      const shown = labels.slice(0, 3).join(', ') + (labels.length > 3 ? `, +${labels.length - 3} more` : '');
      parts.push(`${slug} was saved with untrusted content in context (${shown})`);
      classes.push('untrusted-context');
    }
  }
  if (doorRule(input && input.rule) || doorRule(input && input.description)) {
    parts.push(`${slug} changes Send or Post behaviour`);
    classes.push('door-rule');
  }
  return parts.length ? { reason: parts.join('; '), classes } : null;
}
