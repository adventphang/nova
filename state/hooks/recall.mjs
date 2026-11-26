#!/usr/bin/env node
// recall.mjs — Nova memory store, on-demand recall: `/recall <query>` (formats §10.3, §11.4).
//
// A deliberate search, built from the shared pieces so a note ranks and reads the same way here
// as in push:
//   - notes are parsed by memory-notes.mjs, and only ACTIVE notes are searched: a superseded,
//     closed, expired or quarantined note never appears, nor a note past its `valid_until`
//     (expired in fact before the gardener marks it);
//   - episodes are read by memory-episodes.mjs, ONE RESULT PER ROUND, each with its own id,
//     channel and provenance;
//   - notes and rounds are scored together by memory-rank.mjs (BM25F over whole words,
//     stopwords dropped, a note's name and description weighted over its body), then ordered by
//     how many of the query's words each shares, a note before a round at equal cover, then
//     score (`byRelevance`), so the note about a thing outranks the chatter that mentions it. A
//     deliberate search has no push threshold: any result sharing a word with the query may
//     come back;
//   - people are `kind: people` notes, found like any other note;
//   - every result is scrubbed (scrub.mjs) and framed by provenance through memory-notes.mjs
//     `frame()`: the owner's rulings as theirs, Nova's own notes as hers, outside
//     references and every episode fenced in <untrusted-memory-data>, delimiters neutralised.
//
// It writes nothing, never opens state/secrets/ and never touches the repo.
//
// Invocation:  node state/hooks/recall.mjs <query...>
// Env (formats §1.2, resolved by memory-env.mjs): NOVA_STORE, NOVA_NOW (tests), NOVA_RECALL_K
//              (results, default 5).
//
// British English in prose/comments; American English in identifiers. Node built-ins only.

import { scrubText } from './scrub.mjs';
import { frame, neutraliseDelimiters, isIsoDate, oneLine, readStore } from './memory-notes.mjs';
import { memoryEnv, localDate } from './memory-env.mjs';
import { createIndex, search, noteDoc, tokenize } from './memory-rank.mjs';
import { readEpisodes } from './memory-episodes.mjs';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const ENV = memoryEnv();
const STORE = ENV.store;
const EPISODIC_DIR = ENV.episodicDir;
const TOP_K = Number.parseInt(process.env.NOVA_RECALL_K ?? '5', 10) || 5;
const SNIPPET_CAP = 600; // characters
const CONTEXT_LINES = 3; // +/- lines around a match when no paragraph boundary
const EPISODE_PREFIX = 'episode:';

const today = () => localDate(ENV.now());

// ---------------------------------------------------------------------------
// The searchable store
// ---------------------------------------------------------------------------

// Active notes only (formats §2.4), and none past its `valid_until`. MEMORY.md (core, loaded
// every session) is never searched: memory-notes.mjs readStore, the one reader, never lists it.
function loadNotes(day) {
  return readStore(STORE)
    .filter(({ meta }) => meta.status === 'active' && !(meta.valid_until && isIsoDate(meta.valid_until) && meta.valid_until < day))
    .map(({ slug, meta, body }) => ({ ...meta, slug, body }));
}

// Every round once, by id (a recaptured round keeps its id, §11.3).
function loadEpisodes() {
  const seen = new Set();
  const out = [];
  for (const ep of readEpisodes(EPISODIC_DIR)) {
    if (!ep.id || seen.has(ep.id)) continue;
    seen.add(ep.id);
    const text = [ep.owner ? `Owner: ${ep.owner}` : '', ep.nova ? `Nova: ${ep.nova}` : ''].filter(Boolean).join('\n');
    if (text) out.push({ ...ep, text });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Snippets
// ---------------------------------------------------------------------------

// The passage around the first line holding a query word (whole words, as the ranker reads them):
// its blank-line-delimited paragraph, else +/- CONTEXT_LINES, capped at SNIPPET_CAP. When the
// match was in the note's hook only, the lead paragraph.
function snippet(text, terms) {
  const lines = String(text || '').split(/\r?\n/);
  let hit = lines.findIndex((l) => tokenize(l).some((t) => terms.has(t)));
  if (hit === -1) hit = lines.findIndex((l) => l.trim() !== '');
  if (hit === -1) return '';
  let start = hit;
  while (start > 0 && lines[start - 1].trim() !== '') start--;
  let end = hit;
  while (end < lines.length - 1 && lines[end + 1].trim() !== '') end++;
  let para = lines.slice(start, end + 1).join('\n').trim();
  if (para === '') {
    para = lines.slice(Math.max(0, hit - CONTEXT_LINES), Math.min(lines.length, hit + CONTEXT_LINES + 1)).join('\n').trim();
  }
  if (para.length > SNIPPET_CAP) para = `${para.slice(0, SNIPPET_CAP).trimEnd()} …`;
  return para;
}

// SCRUB — fail-open: a scrub error or a drop removes just this text (null).
function scrubbed(text) {
  if (!text) return '';
  let r;
  try { r = scrubText(text); } catch { return null; }
  if (!r || r.drop) return null;
  return r.clean;
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

const heading = (title, tags) => `# ${neutraliseDelimiters(oneLine(title))} (${neutraliseDelimiters(tags.map(oneLine).filter(Boolean).join(', '))})`;

function noteResult(note, terms) {
  const excerpt = scrubbed(snippet(note.body, terms));
  if (excerpt === null) return null;
  const description = scrubbed(note.description || '');
  if (description === null) return null;
  const ruling = note.ruling ? scrubbed(note.ruling) : null;
  // A body that only repeats the hook adds nothing under it.
  const extra = oneLine(excerpt) === oneLine(description) ? '' : excerpt;
  const framed = frame({ ...note, description, ruling, excerpt: extra });
  return `${heading(note.slug, [note.kind, `prov:${note.provenance}`])}\n${framed}`;
}

function episodeResult(ep, terms) {
  const excerpt = scrubbed(snippet(ep.text, terms));
  if (!excerpt) return null;
  const framed = frame({ kind: 'episode', id: ep.id, channel: ep.channel, prov: ep.prov, ts: ep.ts, excerpt });
  return `${heading(ep.id, ['episode', ep.channel, `prov:${ep.prov}`])}\n${framed}`;
}


// The order of a deliberate search: the result sharing more of the query's words first; then, at
// equal cover, a note before an episode round, because a note is what was kept from the
// conversations and a round is only what was said (BM25 alone lets a short round that repeats the
// words outrank the note about them); then the ranker's score; then the id, so the order is stable.
function byRelevance(episodes) {
  return (a, b) => (b.matched.length - a.matched.length)
    || (Number(episodes.has(a.id)) - Number(episodes.has(b.id)))
    || (b.score - a.score)
    || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function main() {
  const query = process.argv.slice(2).join(' ').trim();
  if (!query) {
    console.log('usage: node state/hooks/recall.mjs <query…>');
    return 0;
  }

  const terms = new Set(tokenize(query));

  const notes = loadNotes(today());
  const episodes = loadEpisodes();
  const bySlug = new Map(notes.map((n) => [n.slug, n]));
  const byEpisode = new Map(episodes.map((e) => [`${EPISODE_PREFIX}${e.id}`, e]));
  const index = createIndex([
    ...notes.map(noteDoc),
    ...episodes.map((e) => ({ id: `${EPISODE_PREFIX}${e.id}`, fields: { body: e.text } })),
  ]);
  const ranked = search(index, query, { threshold: 0, minTerms: 1 }).sort(byRelevance(byEpisode));

  // Scrub and frame best first, until TOP_K survive. A dropped result makes room for the next.
  const found = [];
  for (const r of ranked) {
    if (found.length >= TOP_K) break;
    const out = byEpisode.has(r.id) ? episodeResult(byEpisode.get(r.id), terms) : noteResult(bySlug.get(r.id), terms);
    if (out) found.push({ slug: r.id, out });
  }
  const top = found;

  if (top.length === 0) {
    console.log(`No memory matches for: ${query}`);
    return 0;
  }
  console.log(top.map((t) => t.out).join('\n\n'));
  return 0;
}

// FAIL-OPEN — never a non-zero exit, never a stack trace to the owner.
try {
  const code = main();
  process.exit(typeof code === 'number' ? code : 0);
} catch (err) {
  const reason = (err && err.message) ? err.message : String(err);
  console.log(`recall unavailable: ${reason}`);
  process.exit(0);
}
