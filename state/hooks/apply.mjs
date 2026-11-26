#!/usr/bin/env node
// apply.mjs — Nova's memory store: the ONLY writer of notes and MEMORY.md (formats §3).
//
// Every rule enters memory through Nova's own save, `/remember`, and this code decides what
// authority it carries. Nothing nightly authors a rule: the nightly path only retires a note
// once a merged file fix governs it.
//
// /remember (.claude/commands/remember.md; the parser, serialiser and shape gate are
// memory-notes.mjs):
//   node state/hooks/apply.mjs --remember <file.json|-> [--dry-run] [--date YYYY-MM-DD]
//        {"slug","rule","kind","subject","routed_to", optional "ruling","episode","type",
//         "applies_to","valid_from","valid_until","supersedes","pinned","description","body"}.
//        ADD when the slug is new, UPDATE (whole note rewritten) when it exists. The gates run in
//        the §3.3 order, and the first to refuse stops the save with nothing written:
//          1. shape            memory-notes.mjs buildNote
//          2. authority        memory-authority.mjs: approval-, gate- and exfiltration-shaped text
//                              refuses (§7); memory carries no authority
//          3. scrub            scrub.mjs: a credential refuses; anything else is redacted
//          4. anchoring        memory-anchor.mjs: a rule-type save (a ruling, or kind core) is
//                              the owner's ruling only when its quote is found in their
//                              authenticated turns; otherwise it is stored as a fenced reference
//                              (§5). The anchor also says when they ruled (`ruled_at`, §2.2).
//          5. influence cap    a standing note (pinned, or the owner's ruling) changes, and a pin,
//                              unpin or supersede happens, only by an anchored ruling; a rewrite
//                              without one, or one that overrides a standing note of the same
//                              subject sideways, goes to state/memory-review.md
//          6. core budget      memory-core.mjs: a save whose note would push core past its budget
//                              is refused (§8)
//   node state/hooks/apply.mjs --retire <slug> [--dry-run]   her own unpinned note -> superseded
//   node state/hooks/apply.mjs --close <slug> [--dry-run]    a commitment, whoever made it -> closed
//   node state/hooks/apply.mjs --garden <ops.json|-> [--dry-run] [--date D]
//        The gardener's itemised ops (formats §12.3), checked by memory-garden-ops.mjs against
//        the notes as they stand; a refused op is printed `REFUSED <op> <slug> — <reason>` and
//        skipped. The rest are written here in one commit, `memory-garden: <n> change(s) <D>`, with
//        an event each (§13).
//   Each prints one §3.4 line ("remember: saved|retired|closed ..."), commits on its own (§3.5)
//   and logs an event (§13). "remember: NOT saved — <reason>." means nothing changed (exit 3).
//   A written save that the owner should hear of (rule-type with untrusted content in context, or a
//   rule that changes Send or Post) also prints "remember: REPORT — <reason>" and appends that one
//   line to state/pending-digest.md, which Nova's boot brief reads (§3.4).
//
// The nightly path (procedures/memory-consolidate.md):
//   node state/hooks/apply.mjs --deltas <file.json|-> [--retire-queue <file.jsonl>] [--dry-run] [--date D]
//   Applies retire-queue DELETEs only. Every ADD and UPDATE goes to review: nothing nightly
//   authors a rule. A DELETE that carries superseded_by_commit is applied without the owner only
//   when ALL hold. The deltas file is model-authored, so the claim is checked against a source
//   the model cannot write:
//   - (target_slug, superseded_by_commit) is a row of the --retire-queue file, which the Night
//     loop appends to and the consolidation step only renames;
//   - the note is active and not pinned;
//   - the commit is an ancestor of main;
//   - the commit is strictly later than the note's last update: by timestamp when the note's
//     `updated` carries a time, else by day, so a same-day row goes to review (memory-git.mjs).
//   The note is marked superseded (kept on disk, git keeps it, dropped from the index). Any other
//   delta goes to state/memory-review.md. Prints "apply: retired <n>: <slug>, <slug>" when any
//   note was retired.
//
// The store's first run (the bootstrap's `node ops/setup.mjs memory-init`):
//   node state/hooks/apply.mjs --init
//   Creates the store if it is missing (memoryStoreFor(mainRepoDir()), or NOVA_STORE), makes it a
//   git repo of its own on `main`, writes `.gitignore` (`episodic/`, the local audit), renders
//   MEMORY.md and RULINGS.md from the notes it holds (none, on a fresh install) and commits
//   `memory: init`. Prints "apply: store initialised <path>". Idempotent: a store that is already
//   its own repo with both files prints "apply: store ready <path>" and changes nothing.
//
// Env (formats §1.2, resolved by memory-env.mjs; tests only): NOVA_STORE, NOVA_STATE_DIR,
//   NOVA_REPO_DIR, NOVA_TRANSCRIPT_DIR, NOVA_NO_COMMIT, NOVA_NOW, NOVA_OWNER_CHAT_ID,
//   NOVA_ANCHOR_WAIT_MS.
//   CLAUDE_CODE_SESSION_ID, set by the harness, names the current transcript. When the store is
//   the live store, a run that sets any override in LIVE_OVERRIDES is refused: "refused: test
//   overrides cannot anchor in the live store (<NAME>)", exit 3.
//
// British English in prose/comments; American English in identifiers.

import { readFileSync, appendFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { scrubFields, formatHits } from './scrub.mjs';
import {
  parseNote, serialiseNote, buildNote, applyAnchor, markStatus, lifecycleRefusal, isStanding,
  oneLine, SLUG_PATTERN, readStore,
} from './memory-notes.mjs';
import { anchorRuling, ownRepo, LAG_WAIT_MS } from './memory-anchor.mjs';
import { memoryEnv, assertNoLiveOverrides, localDate } from './memory-env.mjs';
import {
  atomicWrite, ensureDir, logEvent as writeEvent, appendDigest as writeDigest, AUTHORITY_REFUSAL, SCRUB_REFUSAL,
  INFLUENCE_REFUSAL,
} from './memory-io.mjs';
import { commitOnMain, commitPostdatesNote, commitStore as gitCommitStore, git, identityArgs } from './memory-git.mjs';
import { renderCore, renderRulings, admissionRefusal, RESERVED_SLUGS, RULINGS_FILE } from './memory-core.mjs';
import { sourceCheckLines } from './memory-source-check.mjs';
import { authorityHits, reportReason } from './memory-authority.mjs';
import { storeCommitTime } from './memory-merge.mjs';
import { tokenize } from './memory-rank.mjs';
import {
  readGardenOps, planGardenOps, describeOp, opSlug, GARDEN_EVENTS, gardenCommitMessage,
} from './memory-garden-ops.mjs';

// True only when this file is the process entry point, NOT when imported for exports.
const IS_ENTRYPOINT =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

// ---------------------------------------------------------------------------
// Configuration (memory-env.mjs; live defaults, and no override reaches the live store).
// ---------------------------------------------------------------------------
const ENV = memoryEnv();
const STORE = ENV.store;
const STATE_DIR = ENV.stateDir;
const LIVE = ENV.live;
const REPO_DIR = ENV.repoDir;
const TRANSCRIPT_DIR = ENV.transcriptDir;
const EPISODIC_DIR = ENV.episodicDir;
const INDEX_FILE = join(STORE, 'MEMORY.md');
const RULINGS_PATH = join(STORE, RULINGS_FILE);
const REVIEW_FILE = join(STATE_DIR, 'memory-review.md');

// How long a rule-type save re-reads a lagging transcript before calling its ruling unanchored.
// A test may shorten it; nothing may lengthen it past LAG_WAIT_MS.
function anchorWaitMs() {
  const n = LIVE ? NaN : Number.parseInt(process.env.NOVA_ANCHOR_WAIT_MS ?? '', 10);
  return Number.isFinite(n) ? Math.min(Math.max(n, 0), LAG_WAIT_MS) : LAG_WAIT_MS;
}

const now = () => ENV.now();
const logEvent = (type, fields) => writeEvent(STATE_DIR, type, fields, now());
// One line for Nova's next brief to the owner (MANUAL.md boot step 2 reads the digest).
const appendDigest = (line) => writeDigest(STATE_DIR, `Memory | ${line}`, now());
const commitStore = (paths, msg) => gitCommitStore(STORE, paths, msg);

// ---------------------------------------------------------------------------
// CLI parse
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const out = { dryRun: false, deltas: null, date: null, remember: null, retireQueue: null, retire: null, close: null, garden: null, init: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--init') out.init = true;
    else if (a === '--deltas') out.deltas = argv[++i] || null;
    else if (a.startsWith('--deltas=')) out.deltas = a.slice('--deltas='.length);
    else if (a === '--date') out.date = argv[++i] || null;
    else if (a.startsWith('--date=')) out.date = a.slice('--date='.length);
    else if (a === '--retire-queue') out.retireQueue = argv[++i] || null;
    else if (a.startsWith('--retire-queue=')) out.retireQueue = a.slice('--retire-queue='.length) || null;
    else if (a === '--remember') out.remember = argv[++i] || '-';
    else if (a.startsWith('--remember=')) out.remember = a.slice('--remember='.length) || '-';
    else if (a === '--retire') out.retire = argv[++i] ?? '';
    else if (a.startsWith('--retire=')) out.retire = a.slice('--retire='.length);
    else if (a === '--close') out.close = argv[++i] ?? '';
    else if (a.startsWith('--close=')) out.close = a.slice('--close='.length);
    else if (a === '--garden') out.garden = argv[++i] || '-';
    else if (a.startsWith('--garden=')) out.garden = a.slice('--garden='.length) || '-';
  }
  return out;
}

// ---------------------------------------------------------------------------
// The sideways check of the influence cap: does a save that is not an anchored ruling operate on
// the same ground as a standing note under another slug? Only notes with the save's `subject` are
// compared (§2.2), so a note on another subject never conflicts. A
// shared ACTION token is required, plus enough shared content tokens (or a strong overall
// Jaccard) to be plainly the same behaviour. Topic-word overlap alone never triggers. Tokens are
// the ranker's (memory-rank.mjs), the one tokeniser.
// ---------------------------------------------------------------------------
const JACCARD_THRESHOLD = 0.6;
const MIN_CONTENT_TOKENS = 4;
const CONTRADICTION_MIN_SHARED_CONTENT = 3;

const ACTION_LEXICON = Object.freeze(new Set([
  'widen', 'narrow', 'exclude', 'include', 'add', 'remove', 'drop', 'approve',
  'reject', 'ignore', 'skip', 'send', 'file', 'silence', 'stop', 'start',
  'commit', 'push', 'pull', 'flag', 'escalate', 'pause', 'resume', 'redact',
  'pin', 'forget', 'remember', 'sweep', 'watch', 'brief', 'summarise',
  'prefer', 'avoid', 'use', 'switch', 'rename', 'merge', 'split', 'enable',
  'disable', 'confirm', 'verify', 'check', 'reply', 'forward', 'cite',
]));

function ruleTokens(text) {
  const set = new Set(tokenize(text));
  return { set, actions: new Set([...set].filter((t) => ACTION_LEXICON.has(t))) };
}

function jaccard(a, b) {
  if (a.size === 0 && b.size === 0) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  const union = a.size + b.size - inter;
  return union === 0 ? 0 : inter / union;
}

function standingContradiction(ruleText, notes, selfSlug, subject) {
  if (!subject) return null;
  const P = ruleTokens(ruleText);
  if (P.set.size < MIN_CONTENT_TOKENS) return null;
  for (const n of notes) {
    if (!n || n.status !== 'active' || n.slug === selfSlug || n.subject !== subject || !isStanding(n)) continue;
    const B = ruleTokens(`${n.name || ''} ${n.description || ''}`);
    if (B.set.size < MIN_CONTENT_TOKENS) continue;
    let actionOverlap = 0;
    for (const act of P.actions) if (B.actions.has(act)) actionOverlap++;
    if (actionOverlap < 1) continue;
    let sharedContent = 0;
    for (const t of P.set) { if (B.set.has(t) && !P.actions.has(t)) sharedContent++; }
    if (sharedContent >= CONTRADICTION_MIN_SHARED_CONTENT || jaccard(P.set, B.set) >= JACCARD_THRESHOLD) return n;
  }
  return null;
}

// The store's notes (memory-notes.mjs readStore, the one reader), as the gates read them.
function listNotes() {
  return readStore(STORE).map((n) => ({ slug: n.slug, ...n.meta, _path: n.path, _raw: n.raw }));
}

// ---------------------------------------------------------------------------
// The retire queue — the nightly path's only change.
// ---------------------------------------------------------------------------

// The taken retire-queue file → a Set of "slug@commit" keys, one per row. A missing or
// unreadable file is an empty set, so nothing retires on its own.
function retireKey(slug, commit) {
  return `${String(slug || '').trim()}@${String(commit || '').trim().toLowerCase()}`;
}
function loadRetireQueue(path) {
  const keys = new Set();
  if (!path) return keys;
  let txt = '';
  try { txt = readFileSync(path, 'utf8'); } catch { return keys; }
  for (const line of txt.split(/\n/)) {
    const t = line.trim();
    if (!t) continue;
    try {
      const row = JSON.parse(t);
      if (row && row.note && row.superseded_by_commit) keys.add(retireKey(row.note, row.superseded_by_commit));
    } catch { /* skip malformed */ }
  }
  return keys;
}

// Decides each nightly delta: apply (a retire-queue DELETE) | review | noop. Pure (no writes).
function evaluate(deltas, notesBySlug, todayDate, { commitCheck = (c) => commitOnMain(REPO_DIR, c), retireQueue = new Set() } = {}) {
  const decisions = [];
  for (const d of deltas) {
    const op = String(d.op || '').toUpperCase();
    const slug = String(d.target_slug || '').trim();
    const ruleText = String(d.rule_text || '').trim();
    const reject = (reason) => decisions.push({ verdict: 'review', op, slug, ruleText, reason, delta: d });

    if (op === 'NOOP') { decisions.push({ verdict: 'noop', op, slug, ruleText, delta: d }); continue; }
    if (!slug || !SLUG_PATTERN.test(slug)) { reject('invalid or missing target_slug (a-z, 0-9, -)'); continue; }
    if (op === 'ADD' || op === 'UPDATE') {
      reject(`nightly ${op} is never applied: nothing nightly authors a rule, so a rule enters memory only through /remember`);
      continue;
    }
    if (op !== 'DELETE') { reject(`unknown op '${oneLine(op).slice(0, 20)}'`); continue; }

    const target = notesBySlug.get(slug);
    if (!target) { reject('DELETE target note does not exist'); continue; }
    if (target.pinned) { reject("DELETE of a PINNED protected-core note — the owner's judgement required"); continue; }
    if (!d.superseded_by_commit) {
      reject('DELETE without superseded_by_commit: the nightly path retires only a note that a merged file fix governs');
      continue;
    }
    if (!retireQueue.has(retireKey(slug, d.superseded_by_commit))) {
      reject('retire: superseded_by_commit matches no row of the retire queue'); continue;
    }
    if (target.status && target.status !== 'active') { decisions.push({ verdict: 'noop', op, slug, ruleText, delta: d }); continue; }
    const chk = commitCheck(d.superseded_by_commit);
    if (!chk.ok) { reject(`retire: ${chk.reason}`); continue; }
    if (!commitPostdatesNote(chk, target.updated)) {
      reject(`retire: superseded_by_commit (${chk.iso || chk.date || 'no date'}) is not later than the note's last update (${oneLine(target.updated)})`); continue;
    }
    decisions.push({ verdict: 'apply', op, slug, ruleText, action: 'supersede', retired: true, delta: d });
  }
  return decisions;
}

// The retire-queue write: `status: superseded` and `updated: <date>` in the frontmatter, the body
// untouched (markStatus in memory-notes.mjs).
function markSuperseded(raw, todayDate) {
  return markStatus(raw, 'superseded', todayDate);
}

function readJsonObject(arg) {
  let txt = '';
  try { txt = readFileSync(arg === '-' ? 0 : arg, 'utf8'); } catch { return null; }
  try {
    const o = JSON.parse(txt.trim());
    return o && typeof o === 'object' && !Array.isArray(o) ? o : null;
  } catch { return null; }
}

// One review-queue line. A Night-loop retire proposal carries its reason and commit.
function reviewLine(d, todayDate, label) {
  const dl = d.delta || {};
  const commit = dl.superseded_by_commit
    ? ` @ ${String(dl.superseded_by_commit).replace(/[^0-9a-zA-Z]/g, '').slice(0, 40)}` : '';
  const note = dl.reason
    ? ` [proposed: ${String(dl.reason).replace(/\s+/g, ' ').trim().slice(0, 300)}${commit}]` : '';
  return `- [${todayDate}] ${label || d.op} ${d.slug || '(no slug)'} — ${d.reason}${note}`;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
function readDeltas(arg) {
  let txt;
  try { txt = readFileSync(arg === '-' || arg === null ? 0 : arg, 'utf8'); } catch { txt = ''; }
  txt = (txt || '').trim();
  if (!txt) return [];
  let parsed;
  try { parsed = JSON.parse(txt); } catch { return null; } // null => malformed input
  if (Array.isArray(parsed)) return parsed;
  if (parsed && Array.isArray(parsed.deltas)) return parsed.deltas;
  if (parsed && typeof parsed === 'object') return [parsed];
  return null;
}

function appendReview(lines) {
  ensureDir(STATE_DIR);
  try { appendFileSync(REVIEW_FILE, lines.join('\n') + '\n', 'utf8'); } catch { /* fail-open */ }
}

// Writes MEMORY.md and RULINGS.md (§8, §8.1), each only when its bytes change. Both are rebuilt
// from the same note set wherever either is, so neither can fall behind the other. Returns whether
// either changed.
function writeIfChanged(path, content) {
  let onDisk = null;
  try { onDisk = readFileSync(path, 'utf8'); } catch { onDisk = null; }
  if (onDisk === content) return false;
  atomicWrite(path, content);
  return true;
}
function writeIndex(notes) {
  const core = writeIfChanged(INDEX_FILE, renderCore(notes));
  const sheet = writeIfChanged(RULINGS_PATH, renderRulings(notes));
  return core || sheet;
}

// --init (formats §1): the store as the bootstrap leaves it, a git repo of its own on `main`
// holding `.gitignore`, MEMORY.md and RULINGS.md. Safe to run again.
const STORE_GITIGNORE = 'episodic/';

function runInit() {
  const path = resolve(STORE);
  if (ownRepo(STORE) && existsSync(INDEX_FILE) && existsSync(RULINGS_PATH)) {
    console.log(`apply: store ready ${path}`);
    return 0;
  }
  mkdirSync(STORE, { recursive: true });
  if (!ownRepo(STORE)) {
    const init = git(STORE, ['init', '-q']);
    if (!init.ok) { console.log(`apply: git init failed: ${oneLine(init.stderr) || 'status ' + init.status}`); return 1; }
    // `git init -b` needs git 2.28; pointing HEAD at main before the first commit works on any.
    git(STORE, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  }
  const ignore = join(STORE, '.gitignore');
  let ignored = '';
  try { ignored = readFileSync(ignore, 'utf8'); } catch { ignored = ''; }
  if (!ignored.split(/\r?\n/).some((l) => l.trim() === STORE_GITIGNORE)) {
    writeFileSync(ignore, `${ignored}${ignored && !ignored.endsWith('\n') ? '\n' : ''}${STORE_GITIGNORE}\n`, 'utf8');
  }
  writeIndex(listNotes());
  if (!ENV.noCommit) {
    const add = git(STORE, ['add', '--', '.gitignore', 'MEMORY.md', RULINGS_FILE]);
    const commit = add.ok ? git(STORE, [...identityArgs(STORE), 'commit', '-q', '-m', 'memory: init']) : add;
    if (!commit.ok && !/nothing to commit/i.test(commit.stdout)) {
      console.log(`apply: git commit failed: ${oneLine(commit.stderr || commit.stdout) || 'status ' + commit.status}`);
      return 1;
    }
  }
  logEvent('init', {});
  console.log(`apply: store initialised ${path}`);
  return 0;
}

function main() {
  const refused = assertNoLiveOverrides('apply');
  if (refused) {
    logEvent('refuse', { class: 'live-override' });
    console.log(refused);
    return 3;
  }
  const args = parseArgs(process.argv.slice(2));
  const todayDate = args.date || localDate(now());
  if (args.init) return runInit();
  if (args.retire !== null) return runLifecycle('retire', args.retire, todayDate, args.dryRun);
  if (args.close !== null) return runLifecycle('close', args.close, todayDate, args.dryRun);
  if (args.remember !== null) return runRemember(args.remember, todayDate, args.dryRun);
  if (args.garden !== null) return runGarden(args.garden, todayDate, args.dryRun);
  return runDeltas(args, todayDate);
}

// The scrub of a /remember save (formats §6). Free text (description, ruling, body) comes back
// redacted; the slug and the schema values Nova chose are fixed fields, where any hit refuses.
// Hits name the field as Nova wrote it: `rule` when the description or body came from her rule.
function scrubSave(slug, f, input) {
  const r = scrubFields([
    { field: 'slug', text: slug, fixed: true },
    { field: 'type', text: f.type, fixed: true },
    { field: 'subject', text: f.subject, fixed: true },
    { field: 'routed_to', text: f.routed_to, fixed: true },
    { field: 'applies_to', text: f.applies_to.join(' '), fixed: true },
    { field: input.description ? 'description' : 'rule', text: f.description },
    { field: input.body ? 'body' : 'rule', text: f.body },
    { field: 'ruling', text: f.ruling || '' },
  ]);
  return { refuse: r.refuse, hits: r.hits, description: r.clean[5], body: r.clean[6], ruling: r.clean[7] || null };
}

// /remember (formats §3): Nova's own save, written at once. The gates run in the §3.3 order,
// and the first to refuse stops the save with nothing written.
function runRemember(arg, todayDate, dryRun) {
  const notes = listNotes();
  const bySlug = new Map(notes.map((n) => [n.slug, n]));
  const input = readJsonObject(arg);
  const slugIn = input && typeof input.slug === 'string' ? input.slug.trim() : '';
  const existing = SLUG_PATTERN.test(slugIn) ? bySlug.get(slugIn) || null : null;
  const notSaved = (reason) => { console.log(`remember: NOT saved — ${reason}.`); return 3; };

  // 1. Shape.
  const built = input ? buildNote(input, existing, todayDate) : { error: 'input is not a JSON object' };
  if (built.error) return notSaved(built.error);
  const { slug, op } = built;
  // The generated files' names, on a disk that ignores case (§2.2).
  if (RESERVED_SLUGS.includes(slug)) return notSaved(`${slug} is a reserved slug (the name of a generated file); choose another`);
  let fields = built.fields;
  const refuseToReview = (reason, cls) => {
    if (!dryRun) {
      appendReview([reviewLine({ op: op === 'add' ? 'ADD' : 'UPDATE', slug, reason }, todayDate)]);
      logEvent('refuse', { slug, kind: fields.kind, provenance: fields.provenance, class: cls });
    }
    return notSaved(reason);
  };

  // 2. Authority (formats §7), on the input as given: memory carries no authority.
  const authority = authorityHits(input);
  if (authority.length) {
    return refuseToReview(`${AUTHORITY_REFUSAL} ${formatHits(authority)}`, [...new Set(authority.map((h) => h.class))].join(','));
  }

  // 3. Scrub. A credential refuses; anything else is redacted in what is stored.
  const quote = fields.ruling;
  const scrubbed = scrubSave(slug, fields, input);
  if (scrubbed.refuse) {
    const cls = [...new Set(scrubbed.hits.filter((h) => h.action === 'refuse').map((h) => h.class))].join(',');
    return refuseToReview(`${SCRUB_REFUSAL} ${formatHits(scrubbed.hits)}`, cls);
  }
  fields.description = scrubbed.description;
  fields.body = scrubbed.body;
  fields.ruling = scrubbed.ruling;

  // 4. Anchoring, on the ruling as given (before redaction). Anchored, the note is the owner's
  // ruling; not anchored, it is kept as a fenced reference fact.
  let anchor = null;
  if (built.ruleType) {
    let at;
    ({ anchor, at } = anchorRuling({
      ruling: quote, episode: built.episode, episodicDir: EPISODIC_DIR,
      transcriptDir: TRANSCRIPT_DIR, sessionId: process.env.CLAUDE_CODE_SESSION_ID,
      now: now(), waitMs: anchorWaitMs(),
    }));
    // When the owner ruled: from the anchor, and never earlier than the note under this slug held.
    const prior = existing && existing.provenance === 'owner-stated' ? existing.ruled_at : null;
    fields = applyAnchor(fields, anchor, fields.ruling, todayDate, { episode: built.episode, ruledAt: at, priorRuledAt: prior });
  }
  const anchored = fields.provenance === 'owner-stated';

  // 5. Influence cap. A standing note (pinned, or the owner's ruling) changes only by a newer anchored
  // ruling; so do a pin, an unpin, a supersede, and a rule that overrides one sideways.
  if (!anchored && existing && isStanding(existing)) {
    const why = existing.pinned ? 'pinned' : "the owner's ruling";
    return refuseToReview(`${INFLUENCE_REFUSAL} ${slug} is ${why}; only a newer anchored ruling from the owner changes it`, 'influence-cap');
  }
  // The sideways check runs before the pin and supersede refusals, so a save that overlaps a
  // standing note leaves its trace on the review queue even when it also asks for a pin or a
  // supersede: an influence-cap refusal is a security line.
  if (!anchored) {
    const conflict = standingContradiction(oneLine(input.rule), notes, slug, fields.subject);
    if (conflict) {
      return refuseToReview(`${INFLUENCE_REFUSAL} overlaps standing note '${conflict.slug}'; only a newer anchored ruling from the owner overrides it`, 'influence-cap');
    }
  }
  if (!anchored && built.pinChange) return notSaved('only a save carrying an anchored ruling from the owner may pin or unpin a note');
  let replaced = null;
  if (fields.supersedes) {
    if (!anchored) return notSaved('supersedes is set only by a newer anchored ruling from the owner; retire your own note with --retire instead');
    replaced = bySlug.get(fields.supersedes) || null;
    if (!replaced) return notSaved(`supersedes names no note: ${fields.supersedes}`);
    if (replaced.status !== 'active') return notSaved(`${fields.supersedes} is already ${replaced.status}`);
  }

  // The report (formats §3.4): one line when the owner should hear of this save; none otherwise.
  const report = reportReason({
    slug, input, ruleType: built.ruleType, anchor, transcriptDir: TRANSCRIPT_DIR,
    sessionId: process.env.CLAUDE_CODE_SESSION_ID, roots: { repoDir: REPO_DIR, storeDir: STORE },
  });
  const reportLine = report ? `\nremember: REPORT — ${report.reason}` : '';
  // The note carries the mark of untrusted content in context, set here alone and before the core
  // budget, which counts it, so core and the rulings sheet can show it (§2.2, §8, §8.1). It is
  // sticky: the outside content may have shaped the description, so a clean save clears it only
  // when it rewrites that text.
  const outsideNow = !!report && report.classes.includes('untrusted-context');
  const stillShaped = !!existing && existing.outside_content === true && oneLine(existing.description) === oneLine(fields.description);
  fields.outside_content = outsideNow || stillShaped;

  // 6. Core budget (formats §8). Measured over core as this save would leave it, the note it
  // supersedes retired; only a save whose note takes a core line can be refused, and then nothing
  // is written.
  const after = notes.filter((n) => n.slug !== slug)
    .map((n) => (replaced && n.slug === replaced.slug ? { ...n, status: 'superseded' } : n));
  const full = admissionRefusal([...after, { ...fields, slug, name: slug }], slug);
  if (full) {
    if (!dryRun) logEvent('refuse', { slug, kind: fields.kind, provenance: fields.provenance, class: 'core-budget' });
    return notSaved(full);
  }

  const redacted = scrubbed.hits.length ? `; redacted: ${formatHits(scrubbed.hits)}` : '';
  const dry = dryRun ? ' [dry-run, nothing written]' : '';
  const savedLine = built.ruleType && !anchored
    ? `remember: saved ${slug} as fenced reference — ruling not found in the owner's authenticated turns${dry}${redacted}`
    : `remember: saved ${slug} (${op}) as ${fields.kind}, ${fields.provenance}${dry}${redacted}`;
  // Source check and similar-note check (formats §3.4): printed after the saved line.
  const checks = sourceCheckLines({ slug, rule: oneLine(input.rule), fields, notes, roots: { repoDir: REPO_DIR } })
    .map((l) => `\n${l}`).join('');
  if (dryRun) {
    console.log(`${savedLine}${checks}${reportLine}`);
    return 0;
  }
  const content = serialiseNote(slug, fields);
  atomicWrite(join(STORE, `${slug}.md`), content);
  let projected = notes.filter((n) => n.slug !== slug);
  projected.push({ slug, ...parseNote(content).meta, name: slug });
  const paths = [`${slug}.md`];
  if (replaced) {
    atomicWrite(replaced._path, markStatus(replaced._raw, 'superseded', todayDate, { superseded_by: slug }));
    projected = projected.map((n) => (n.slug === replaced.slug ? { ...n, status: 'superseded', updated: todayDate } : n));
    paths.push(`${replaced.slug}.md`);
  }
  writeIndex(projected);
  logEvent('save', { slug, kind: fields.kind, provenance: fields.provenance, anchor: fields.anchor ?? null });
  if (replaced) logEvent('supersede', { slug: replaced.slug, kind: replaced.kind, provenance: replaced.provenance });
  for (const cls of new Set(scrubbed.hits.map((h) => h.class))) logEvent('redact', { slug, class: cls });
  const subject = `remember: ${slug} (${op}) ${todayDate}`;
  if (!ENV.noCommit) commitStore(paths, subject);
  if (report) {
    appendDigest(`REPORT — ${report.reason}`);
    logEvent('report', { slug, kind: fields.kind, provenance: fields.provenance, class: report.classes.join(',') });
  }
  console.log(`${savedLine}${checks}${reportLine}`);
  return 0;
}

// --retire <slug> and --close <slug> (formats §2.4): the note stays on disk and in git, marked,
// and leaves the index. Each is its own commit.
function runLifecycle(op, slugArg, todayDate, dryRun) {
  const notSaved = (reason) => { console.log(`remember: NOT saved — ${reason}.`); return 3; };
  const slug = String(slugArg || '').trim();
  if (!SLUG_PATTERN.test(slug)) return notSaved('slug must be kebab-case (a-z, 0-9, -)');
  const notes = listNotes();
  const target = notes.find((n) => n.slug === slug);
  if (!target) return notSaved(`no note named ${slug}`);
  const refusal = lifecycleRefusal(target, op, slug);
  if (refusal) return notSaved(refusal);

  const status = op === 'retire' ? 'superseded' : 'closed';
  const done = `remember: ${op === 'retire' ? 'retired' : 'closed'} ${slug}`;
  if (dryRun) {
    console.log(`${done} [dry-run, nothing written]`);
    return 0;
  }
  atomicWrite(target._path, markStatus(target._raw, status, todayDate));
  writeIndex(notes.map((n) => (n.slug === slug ? { ...n, status, updated: todayDate } : n)));
  logEvent(op, { slug, kind: target.kind, provenance: target.provenance });
  if (!ENV.noCommit) commitStore([`${slug}.md`], `remember: ${op} ${slug} ${todayDate}`);
  console.log(done);
  return 0;
}

// --garden <ops.json|->: the gardener's itemised ops (formats §12.3). memory-garden-ops.mjs
// checks each against the notes as they stand and against the core budget; the applied ones are
// written here together in one commit. A refused op is printed and skipped.
function runGarden(arg, todayDate, dryRun) {
  const ops = readGardenOps(arg);
  if (ops === null) {
    console.log('apply: malformed --garden JSON; refusing to proceed (nothing written).');
    return 1;
  }
  const notes = readStore(STORE);
  // The clock's day decides expiry, as push and /recall decide it; --date is what `updated` records.
  const { applied, refused, changed, projected } = planGardenOps(ops, notes, {
    today: localDate(now()), todayDate, commitTime: (slug) => storeCommitTime(STORE, slug),
  });
  const lines = [
    ...applied.map((op) => describeOp(op)),
    ...refused.map(({ op, reason }) => `REFUSED ${describeOp(op)} — ${reason}`),
  ];
  if (dryRun) {
    console.log(`# apply --garden --dry-run  date=${todayDate}  ops=${ops.length}`);
    for (const l of lines) console.log(l);
    console.log(`apply: garden ${todayDate}: applied=${applied.length} refused=${refused.length} [dry-run, nothing written]`);
    return 0;
  }
  const written = [];
  for (const [slug, x] of changed) {
    atomicWrite(x.path, x.raw);
    written.push(`${slug}.md`);
  }
  const indexChanged = writeIndex(projected);
  for (const op of applied) logEvent(GARDEN_EVENTS[String(op.op).toUpperCase()], { slug: opSlug(op) });
  for (const { op } of refused) logEvent('refuse', { slug: opSlug(op), class: 'garden' });
  if (!ENV.noCommit && (written.length || indexChanged)) {
    commitStore(written, written.length ? gardenCommitMessage(applied, todayDate) : `memory-consolidate: rebuild MEMORY.md ${todayDate}`);
  }
  for (const l of lines) console.log(l);
  console.log(`apply: garden ${todayDate}: applied=${applied.length} refused=${refused.length}`);
  return 0;
}

// The nightly path: retire-queue DELETEs only (formats §3.1).
function runDeltas({ dryRun, deltas: deltasArg, retireQueue: retireQueueArg }, todayDate) {
  const notes = listNotes();
  const notesBySlug = new Map(notes.map((n) => [n.slug, n]));

  const deltas = readDeltas(deltasArg);
  if (deltas === null) {
    console.log('apply: malformed --deltas JSON; refusing to proceed (no L3 mutation).');
    return 1;
  }

  const decisions = evaluate(deltas, notesBySlug, todayDate, { retireQueue: loadRetireQueue(retireQueueArg) });
  const projected = new Map(notes.map((n) => [n.slug, { ...n }]));
  const applied = decisions.filter((d) => d.verdict === 'apply');
  const review = decisions.filter((d) => d.verdict === 'review');
  const noops = decisions.filter((d) => d.verdict === 'noop');
  for (const dec of applied) {
    const cur = projected.get(dec.slug);
    if (cur) { cur.status = 'superseded'; cur.updated = todayDate; }
  }

  // ---- DRY-RUN: print everything, write/commit NOTHING. ----
  if (dryRun) {
    console.log(`# apply --dry-run  date=${todayDate}  deltas=${deltas.length}`);
    console.log(`# applied=${applied.length} review=${review.length} noop=${noops.length}`);
    for (const d of applied) console.log(`RETIRE  ${d.slug}  (marks superseded, drops from the index)`);
    for (const d of review) console.log(`REVIEW  ${d.slug || '(no slug)'}  ${d.reason}`);
    for (const d of noops) console.log(`NOOP    ${d.slug}`);
    console.log('\n# --- projected MEMORY.md index (NOT written) ---');
    console.log(renderCore(Array.from(projected.values())));
    console.log(`# --- projected ${RULINGS_FILE} (NOT written) ---`);
    console.log(renderRulings(Array.from(projected.values())));
    if (review.length) {
      console.log('# --- would append to memory-review.md ---');
      for (const d of review) console.log(reviewLine(d, todayDate));
    }
    return 0;
  }

  // ---- REAL APPLY: mark each retired note, rebuild the index, append review, commit. ----
  const written = [];
  for (const dec of applied) {
    const target = notesBySlug.get(dec.slug);
    atomicWrite(target._path, markSuperseded(target._raw, todayDate));
    logEvent('retire', { slug: dec.slug, kind: target.kind, provenance: target.provenance });
    written.push(dec.slug);
  }
  // The index is written only when its bytes change, so an idle night leaves MEMORY.md untouched.
  const indexChanged = writeIndex(Array.from(projected.values()));
  if (review.length) appendReview(review.map((d) => reviewLine(d, todayDate)));

  // An index-only rebuild is committed too, so the working tree the harness loads stays clean.
  // A retirement's body names each note and its reason, so the store's history shows where each
  // rule now lives.
  if (!ENV.noCommit && (written.length > 0 || indexChanged)) {
    const why = applied.filter((d) => written.includes(d.slug) && d.delta && d.delta.reason)
      .map((d) => `- ${d.slug}: ${oneLine(d.delta.reason).slice(0, 300)}`);
    commitStore(written.map((s) => `${s}.md`), written.length
      ? `memory-consolidate: retire ${written.length} note(s) ${todayDate}${why.length ? `\n\n${why.join('\n')}` : ''}`
      : `memory-consolidate: rebuild MEMORY.md ${todayDate}`);
  }

  console.log(`apply: ${todayDate}: applied=${applied.length} review=${review.length} noop=${noops.length}; notes written=${written.length}`);
  if (written.length) console.log(`apply: retired ${written.length}: ${written.join(', ')}`);
  return 0;
}

// FAIL-OPEN — never wedge. Runs ONLY as a CLI, never on import.
if (IS_ENTRYPOINT) {
  try {
    const code = main();
    process.exit(typeof code === 'number' ? code : 0);
  } catch (err) {
    const reason = err && err.message ? err.message : String(err);
    console.log(`apply unavailable: ${reason}`);
    process.exit(0);
  }
}

export {
  evaluate, standingContradiction, reviewLine, loadRetireQueue, retireKey, markSuperseded,
};
