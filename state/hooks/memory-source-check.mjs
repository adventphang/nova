// memory-source-check.mjs — the save-time source check and similar-note check (formats §3.4).
//
// A correction should reach the file that caused the mistake, and an update should replace a note
// rather than duplicate it. After the gates pass, `apply.mjs --remember` calls `sourceCheckLines`
// once, and prints what it returns after the saved line:
//
//   source-check: <path>:<line>            a file line whose wording may contradict the new rule
//   similar-note: <slug> (<kind>, <status>) an active note the save may duplicate
//
// Containment (formats §3.4). The check reads only these roots of Nova's repo (NOVA_REPO_DIR), and
// reports only paths inside them, in the `applies_to` path grammar: `procedures/`,
// `.claude/skills/`, `.claude/commands/`, `MANUAL.md` and `CLAUDE.md`.
// A line never carries file text, only the path and the 1-based line number, so nothing read here
// (a secret, a person's details) reaches the transcript. A symlink or junction is never followed,
// and a file whose real path leaves its root is skipped.
//
// Key terms are the ranker's tokens (memory-rank.mjs) of the subject, the rule and the ruling. A
// file line must share terms of the rule itself; the subject only ranks. Near-match notes come
// from the ranker's own rankNotes, at its own threshold.
//
// Fail-open: any error yields no lines. The check informs Nova; it never stops a save.
//
// The gardener (garden.mjs, §12.3) asks the same matcher, through `fileHits`, whether a note's
// governing file now holds its rule, so there is one matcher for both.
//
// British English in prose and comments; American English in identifiers.

import { readdirSync, readFileSync, lstatSync, realpathSync } from 'node:fs';
import { join, sep } from 'node:path';

import { tokenize, rankNotes } from './memory-rank.mjs';
import { memoryEnv } from './memory-env.mjs';

// The roots, relative to their base. A trailing `/` is a folder.
const REPO_ROOTS = Object.freeze(['procedures/', '.claude/skills/', '.claude/commands/', 'MANUAL.md', 'CLAUDE.md']);

const TEXT_EXTENSIONS = /\.(md|mjs|cjs|js|py|json|txt|ya?ml|sh)$/i;
const SKIP_DIRS = new Set(['node_modules']);
const MAX_FILE_BYTES = 1024 * 1024;
const MAX_FILES = 5000;
const MAX_DEPTH = 8;

const MAX_SOURCE_LINES = 6;
const MAX_LINES_PER_FILE = 3;
const MAX_SIMILAR_NOTES = 5;

// A term is distinctive when it sits on at most this many lines of the roots (or this share).
const DISTINCTIVE_MIN_LINES = 20;
const DISTINCTIVE_SHARE = 0.002;

// Words of a rule that say nothing about where it lives, dropped on top of the ranker's stopwords.
const RULE_FILLER = Object.freeze(new Set([
  'always', 'never', 'instead', 'rather', 'use', 'used', 'make', 'made', 'give', 'keep', 'new',
  'old', 'note', 'rule', 'file', 'line', 'save', 'saved', 'remember',
]));

// The ranker's whole-word tokens (memory-rank.mjs), with one more fold on both sides so the forms
// a procedure and a ruling use still meet: `authorised`, `authorize` and `authorise` all become
// `authoris`, and `created` meets `create`. It need only be consistent, not a dictionary stem.
export function keyTerms(text) {
  const out = new Set();
  for (const tok of tokenize(text)) {
    if (RULE_FILLER.has(tok)) continue;
    let t = tok.replace(/iz(e|ed|es|ing)$/, 'is$1');
    if (t.length > 4 && t.endsWith('e')) t = t.slice(0, -1);
    out.add(t);
  }
  return out;
}

// How many key terms a line must share before it is worth Nova's look: two for a short rule,
// three for a longer one; one fewer in a file the save names in `applies_to` or `routed_to`.
function threshold(termCount, named) {
  const base = Math.max(2, Math.min(3, Math.ceil(termCount * 0.3)));
  return named ? base - 1 : base;
}

// A file under `base` whose real path is still inside `base`, walked without following links.
function* walk(base, rel, depth = 0) {
  const abs = join(base, rel);
  let st;
  try { st = lstatSync(abs); } catch { return; }
  if (st.isSymbolicLink()) return;
  if (st.isFile()) {
    if (TEXT_EXTENSIONS.test(rel) && st.size <= MAX_FILE_BYTES) yield rel;
    return;
  }
  if (!st.isDirectory() || depth > MAX_DEPTH) return;
  let entries = [];
  try { entries = readdirSync(abs, { withFileTypes: true }); } catch { return; }
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const e of entries) {
    if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
    yield* walk(base, rel ? `${rel}/${e.name}` : e.name, depth + 1);
  }
}

function inside(base, abs) {
  try {
    const realBase = realpathSync(base);
    const real = realpathSync(abs);
    return real === realBase || real.startsWith(realBase.endsWith(sep) ? realBase : realBase + sep);
  } catch {
    return false;
  }
}

// Every readable file in the roots, as { ref, abs } with `ref` in the path grammar.
function corpus(repoDir) {
  const out = [];
  if (!repoDir) return out;
  for (const root of REPO_ROOTS) {
    for (const rel of walk(repoDir, root.replace(/\/$/, ''))) {
      if (out.length >= MAX_FILES) return out;
      const abs = join(repoDir, rel);
      if (!inside(repoDir, abs)) continue;
      out.push({ ref: rel, abs });
    }
  }
  return out;
}

function namedBy(ref, named) {
  const r = ref.toLowerCase();
  return named.some((n) => (n.endsWith('/') ? r.startsWith(n) : r === n));
}

// A hit is a line read together with the next one, since Markdown wraps a sentence across lines;
// it is reported at its first line, and a hit beside one already reported is dropped. It counts
// the rule's terms it shares. A subject term only lifts it in the ranking, since the subject is
// often the file's own name and would match every heading. Two shared terms must be distinctive
// (rare across the roots), so common words ("first", "end") never make a hit on their own; a
// rule with only one distinctive term among the roots needs that one. Rarer terms rank higher.
// The roots read once, each line as its key terms. A caller checking many rules in one run (the
// gardener) passes a `cache` object, so the roots are read and tokenised once for all of them.
function corpusTerms(repoDir, cache) {
  if (cache && cache.files) return cache.files;
  const files = [];
  for (const { ref, abs } of corpus(repoDir)) {
    let text = '';
    try { text = readFileSync(abs, 'utf8'); } catch { continue; }
    files.push({ ref, rows: text.split(/\r?\n/).map((line) => ({ blank: line.trim() === '', terms: keyTerms(line) })) });
  }
  if (cache) cache.files = files;
  return files;
}

function scanHits(terms, named, repoDir, cache = null) {
  const files = [];
  const df = new Map();
  let total = 0;
  for (const { ref, rows: lines } of corpusTerms(repoDir, cache)) {
    const rows = lines.map((l) => {
      total++;
      const rule = new Set();
      const subject = new Set();
      for (const t of l.terms) {
        if (terms.rule.has(t)) { rule.add(t); df.set(t, (df.get(t) || 0) + 1); }
        else if (terms.subject.has(t)) subject.add(t);
      }
      return { blank: l.blank, rule, subject };
    });
    if (rows.some((r) => r.rule.size)) files.push({ ref, rows });
  }
  const rare = Math.max(DISTINCTIVE_MIN_LINES, total * DISTINCTIVE_SHARE);
  const distinctive = (t) => df.get(t) <= rare;
  const needRare = Math.min(2, [...df.keys()].filter(distinctive).length);
  if (needRare === 0) return [];
  const weight = (t) => Math.log(1 + total / df.get(t));
  const hits = [];
  for (const { ref, rows } of files) {
    const need = threshold(terms.rule.size, namedBy(ref, named));
    const candidates = [];
    rows.forEach((row, i) => {
      if (!row.rule.size) return;
      const next = rows[i + 1] && !rows[i + 1].blank ? rows[i + 1] : null;
      const rule = new Set([...row.rule, ...(next ? next.rule : [])]);
      const subject = new Set([...row.subject, ...(next ? next.subject : [])]);
      const shared = [...rule];
      if (shared.length < need || shared.filter(distinctive).length < needRare) return;
      candidates.push({ ref, line: i + 1, shared, score: shared.reduce((a, t) => a + weight(t), 0) + subject.size / 2 });
    });
    candidates.sort((a, b) => b.score - a.score || a.line - b.line);
    const kept = [];
    for (const c of candidates) {
      if (kept.length >= MAX_LINES_PER_FILE) break;
      if (!kept.some((k) => Math.abs(k.line - c.line) <= 1)) kept.push(c);
    }
    hits.push(...kept);
  }
  return hits.sort((a, b) => b.score - a.score || (a.ref < b.ref ? -1 : a.ref > b.ref ? 1 : 0) || a.line - b.line);
}

function sourceLines(terms, named, repoDir) {
  return scanHits(terms, named, repoDir).slice(0, MAX_SOURCE_LINES).map((h) => `source-check: ${h.ref}:${h.line}`);
}

// Active notes on the same subject first, then the ranker's near matches for the new note's text.
function similarLines(slug, subject, query, notes) {
  const subj = String(subject || '').toLowerCase();
  const active = (notes || []).filter((n) => n && n.slug !== slug && (n.status || 'active') === 'active');
  const same = active.filter((n) => subj && String(n.subject || '').toLowerCase() === subj);
  const near = rankNotes(active.filter((n) => !same.includes(n)), query).map((r) => r.note);
  return [...same.sort((a, b) => (a.slug < b.slug ? -1 : 1)), ...near]
    .slice(0, MAX_SIMILAR_NOTES)
    .map((n) => `similar-note: ${n.slug} (${n.kind || 'lesson'}, ${n.status || 'active'})`);
}

// The key terms of a rule: those of the rule, description and ruling, less the subject's.
function ruleTerms(rule, f) {
  const subjectText = String(f.subject || '').replace(/-/g, ' ');
  const ruleText = [rule, f.description, f.ruling].filter(Boolean).join(' ');
  const subject = keyTerms(subjectText);
  return { subjectText, ruleText, terms: { rule: new Set([...keyTerms(ruleText)].filter((t) => !subject.has(t))), subject } };
}

function namedPaths(f) {
  return [...(f.applies_to || []), f.routed_to]
    .filter((p) => typeof p === 'string' && p !== 'memory')
    .map((p) => p.toLowerCase());
}

// The roots the caller resolved (memory-env.mjs), else this process's.
const rootsOf = (roots) => (roots && roots.repoDir ? roots : memoryEnv());

// The one entry point. `fields` are the note's fields as built; `rule` is the input rule; `notes`
// the store's notes as listed; `roots` the repo the caller resolved. Returns the lines
// to print, in order; [] on any error.
export function sourceCheckLines({ slug, rule, fields, notes, roots = null }) {
  try {
    const f = fields || {};
    const { subjectText, ruleText, terms } = ruleTerms(rule, f);
    if (terms.rule.size === 0 && terms.subject.size === 0) return [];
    const { repoDir } = rootsOf(roots);
    return [
      ...sourceLines(terms, namedPaths(f), repoDir),
      ...similarLines(slug, f.subject, `${subjectText} ${ruleText}`, notes),
    ];
  } catch {
    return [];
  }
}

// The gardener's use of the same check (§12.3): the hits in one governing file (a path, or a folder
// ending `/`, in the path grammar) for a note's rule, by the same matcher and thresholds as a save.
// Pass one `cache` object ({}) to every call of a run. Returns [{ ref, line, shared, of }], strongest first: `shared` is the rule's key terms the line
// (with the next non-blank one) holds, and `of` how many key terms the rule has. [] on any error.
export function fileHits({ rule, fields, file, roots = null, cache = null }) {
  try {
    const f = fields || {};
    const { terms } = ruleTerms(rule, f);
    if (terms.rule.size === 0) return [];
    const want = String(file || '').toLowerCase();
    if (!want) return [];
    const { repoDir } = rootsOf(roots);
    return scanHits(terms, namedPaths(f), repoDir, cache)
      .filter((h) => (want.endsWith('/') ? h.ref.toLowerCase().startsWith(want) : h.ref.toLowerCase() === want))
      .map((h) => ({ ref: h.ref, line: h.line, shared: h.shared, of: terms.rule.size }));
  } catch {
    return [];
  }
}
