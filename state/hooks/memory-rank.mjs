// memory-rank.mjs — the one note ranker of the memory mechanism (formats §10.2).
//
// The push ranks Nova's notes against each incoming message here. /recall, the read and Door
// pushes and the gardener's near-duplicate candidates reuse it, so a note ranks the same way
// everywhere. A pure library: no I/O, no entry point, Node built-ins only.
//
// HOW IT RANKS. BM25 over whole words (Okapi BM25, k1 1.2, b 0.75), with each field weighted
// before the sum (BM25F): a word in the note's name or description counts more than the same
// word in its body. Words are folded (NFKD, diacritics dropped, lower case), English stopwords
// and chat filler are dropped, and a light suffix fold maps "tickets" to "ticket" and
// "booking" to "book" on both sides. A word matches only a whole word: "art" never matches
// "start". An alias table maps a query word onto the word notes use ("favorite" -> "favourite").
//
// WHAT QUALIFIES. A result qualifies when its score is at least SCORE_THRESHOLD and it shares at
// least MIN_MATCHED_TERMS distinct words with the query, so one shared word never pushes a
// note. Both constants are calibrated against the golden set and the trivial set in
// fixtures/memory/golden/ (formats §12.7); change them only with that suite green.
//
// API
//   tokenize(text, { aliases })        -> [word]   folded, stemmed, stopwords dropped, in order

//   quoteWords(text)                   -> [word]   the quote match's normalisation (formats §5.1):
//                                                  NFKC, lower case, straight quotes, apostrophes kept
//   isTrivial(text)                    -> boolean  an acknowledgement, or under 2 content words
//   createIndex(docs, { weights, aliases })
//                                       -> index    docs: [{ id, fields: { name, description, subject, body } }]
//   search(index, query, { limit, threshold, minTerms, aliases })
//                                       -> [{ id, score, matched }]  best first, ties by id
//   noteDoc(note)                      -> the index document for a parsed note ({ slug, description, subject, body })
//   rankNotes(notes, query, opts)      -> [{ slug, score, matched, note }]  the two above in one call
//   SCORE_THRESHOLD, MIN_MATCHED_TERMS, FIELD_WEIGHTS, STOPWORDS, ACKNOWLEDGEMENTS, ALIASES
//
// It is the one tokeniser of the mechanism: the applier's contradiction check, the save-time
// source check, and quote anchoring and the detector (`quoteWords`) all read words here.
//
// British English in prose and comments; American English in identifiers.

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------

// The lowest BM25F score that pushes a note. Calibrated on the golden set (42 notes): the
// weakest golden match scores about 5.2, and no off-topic case shares two words with any note.
export const SCORE_THRESHOLD = 4.0;
// The fewest distinct query words a qualifying note must share. One rare word alone scores up
// to about 6 (a stray "work" or "hotel"), so the threshold by itself can't keep it out.
export const MIN_MATCHED_TERMS = 2;
// Field weights (BM25F). The slug and description are the note's hook; the body is detail.
export const FIELD_WEIGHTS = Object.freeze({ name: 3, description: 2, subject: 2, body: 1 });
const K1 = 1.2;
const B = 0.75;
// A body beyond this is detail the hook already summarises; capping it keeps long notes from
// drowning short ones and keeps the hook fast.
const BODY_CHARS = 4000;

// English stopwords plus chat filler and words on almost every note.
export const STOPWORDS = new Set(`
a about above after again against all also am an and any are aren as at be because been before
being below between both but by can cannot could couldn did didn do does doesn doing don down
during each either else ever few for from further get gets got had hadn has hasn have haven
having he her here hers herself him himself his how however i if in into is isn it its itself
just let lets like ll me might mine more most much must mustn my myself need needs no nor not
now of off on once one only or other ought our ours ourselves out over own per please pls
quite re really s same shall shan she should shouldn so some such t than that thats the their
theirs them themselves then there these they this those though through thus to too under until
up upon us ve very via was wasn we were weren what whats when where which while who whom whose
why will with within without won would wouldn y yet you your yours yourself yourselves
hi hey hello ok okay oh ah um yeah yep yup thanks thank thx cheers sure kindly maybe
nova owner
`.split(/\s+/).filter(Boolean));

// Whole messages that only acknowledge. Compared after folding and stripping punctuation.
export const ACKNOWLEDGEMENTS = new Set([
  'ok', 'okay', 'k', 'kk', 'thanks', 'thank you', 'thanks nova', 'ty', 'thx', 'cheers', 'yes',
  'yes please', 'yep', 'yeah', 'no', 'nope', 'sure', 'noted', 'got it', 'cool', 'great', 'nice',
  'nice one', 'good', 'perfect', 'lovely', 'go', 'go ahead', 'send it', 'approve', 'approved',
  'do it', 'done', 'ok thanks', 'ok thank you', 'sounds good', 'all good', 'later', 'never mind',
]);

// Query word -> the word notes use. Applied to both sides, so a note may use either.
// American spellings onto the British ones notes are written in.
export const ALIASES = Object.freeze({
  favorite: 'favourite',
  color: 'colour',
  gray: 'grey',
});

// ---------------------------------------------------------------------------
// Tokeniser
// ---------------------------------------------------------------------------

function fold(text) {
  return String(text === null || text === undefined ? '' : text)
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/'s\b/g, '');
}

// A light, conservative suffix fold. It needs only to map the same word's forms together on
// both sides, never to produce a dictionary stem.
function stem(w) {
  if (/^\d/.test(w)) return w;
  if (w.length > 4 && w.endsWith('ies')) return `${w.slice(0, -3)}y`;
  if (w.length > 5 && w.endsWith('ing')) return w.slice(0, -3);
  if (w.length > 4 && w.endsWith('ed') && !w.endsWith('eed')) return w.slice(0, -2);
  if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') && !w.endsWith('us') && !w.endsWith('is')) return w.slice(0, -1);
  return w;
}

function rawWords(text) {
  return fold(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}


// The §5.1 normalisation for quote anchoring: NFKC; lower case; curly quotes straight; every
// character that isn't a letter, a digit or an apostrophe a space. Nothing is stemmed or dropped,
// because a quote must match the owner's words, not their topic.
export function quoteWords(text) {
  return String(text === null || text === undefined ? '' : text)
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[‘’‚‛′]/g, "'")
    .replace(/[“”„‟″]/g, '"')
    .replace(/[^\p{L}\p{N}']+/gu, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
}

// The alias table as a Map of own entries only, so a word such as "constructor" or "toString"
// is never looked up on Object.prototype. `aliases` is a plain object or a Map; a value that
// isn't a word is ignored.
function aliasTable(aliases) {
  const table = new Map();
  for (const src of [ALIASES, aliases]) {
    if (!src) continue;
    for (const [k, v] of src instanceof Map ? src : Object.entries(src)) {
      if (typeof k === 'string' && typeof v === 'string' && v) table.set(k, v);
    }
  }
  return table;
}
const BASE_ALIASES = aliasTable(null);

export function tokenize(text, { aliases } = {}) {
  const table = aliases ? aliasTable(aliases) : BASE_ALIASES;
  const out = [];
  for (const w of rawWords(text)) {
    if (w.length < 2 || STOPWORDS.has(w)) continue;
    const s = stem(w);
    if (STOPWORDS.has(s)) continue;
    out.push(table.get(s) || table.get(w) || s);
  }
  return out;
}

export function isTrivial(text) {
  const plain = rawWords(text).join(' ');
  if (ACKNOWLEDGEMENTS.has(plain)) return true;
  return new Set(tokenize(text)).size < 2;
}

// ---------------------------------------------------------------------------
// Index and search (BM25F)
// ---------------------------------------------------------------------------

export function createIndex(docs, { weights = FIELD_WEIGHTS, aliases } = {}) {
  const entries = [];
  const df = new Map();
  let totalLength = 0;
  for (const doc of docs || []) {
    if (!doc || doc.id === undefined || doc.id === null) continue;
    const tf = new Map();
    let length = 0;
    for (const [field, w] of Object.entries(weights)) {
      const value = doc.fields ? doc.fields[field] : null;
      if (value === undefined || value === null || value === '') continue;
      for (const t of tokenize(value, { aliases })) {
        tf.set(t, (tf.get(t) || 0) + w);
        length += w;
      }
    }
    for (const t of tf.keys()) df.set(t, (df.get(t) || 0) + 1);
    totalLength += length;
    entries.push({ id: doc.id, tf, length });
  }
  return { entries, df, n: entries.length, avgLength: entries.length ? totalLength / entries.length : 0, aliases };
}

export function search(index, query, { limit = Infinity, threshold = SCORE_THRESHOLD, minTerms = MIN_MATCHED_TERMS, aliases } = {}) {
  const terms = [...new Set(tokenize(query, { aliases: aliases || index.aliases }))];
  if (!terms.length || !index.n) return [];
  const idf = new Map(terms.map((t) => {
    const d = index.df.get(t) || 0;
    return [t, Math.log(1 + (index.n - d + 0.5) / (d + 0.5))];
  }));
  const out = [];
  for (const e of index.entries) {
    let score = 0;
    const matched = [];
    const norm = K1 * (1 - B + B * (index.avgLength ? e.length / index.avgLength : 1));
    for (const t of terms) {
      const f = e.tf.get(t);
      if (!f) continue;
      matched.push(t);
      score += idf.get(t) * ((f * (K1 + 1)) / (f + norm));
    }
    if (matched.length < minTerms || score < threshold || score <= 0) continue;
    out.push({ id: e.id, score, matched });
  }
  out.sort((a, b) => (b.score - a.score) || (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0));
  return Number.isFinite(limit) ? out.slice(0, limit) : out;
}

// ---------------------------------------------------------------------------
// Notes
// ---------------------------------------------------------------------------

export function noteDoc(note) {
  const slug = String(note.slug || note.name || '');
  return {
    id: slug,
    fields: {
      name: slug.replace(/-/g, ' '),
      description: note.description || '',
      subject: note.subject ? String(note.subject).replace(/-/g, ' ') : '',
      body: String(note.body || '').slice(0, BODY_CHARS),
    },
  };
}

export function rankNotes(notes, query, opts = {}) {
  const list = (notes || []).filter((n) => n && (n.slug || n.name));
  const bySlug = new Map(list.map((n) => [String(n.slug || n.name), n]));
  const index = createIndex(list.map(noteDoc), opts);
  return search(index, query, opts).map((r) => ({ slug: r.id, score: r.score, matched: r.matched, note: bySlug.get(r.id) }));
}
