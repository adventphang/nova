// scrub.mjs — the shared secret/PII/PHI scrub.
//
// One definition, four call sites: the applier (apply.mjs, every note it writes), capture
// (capture.mjs, every episode span), /recall (recall.mjs, every snippet) and the Night-loop
// scan (self-improve-scan.mjs, evidence). Node built-ins only, plus nova-config.mjs beside it
// (the owner's name); importable from an .mjs hook.
//
// REFUSE ONLY CREDENTIALS, REDACT THE REST (formats §6; ADR 0002):
//   - Credentials refuse: private keys, JWTs and bearer headers, named API-key prefixes,
//     credential assignments (`password: …`), Luhn-valid card numbers, and an opaque
//     high-entropy value beside a credential word or in an assignment. Even a redacted copy
//     would record that a credential sat there, so the text is not kept at all.
//   - Everything else is redacted in place and the rest kept: email, phone, a national id
//     number, MRN, a plain word after a credential label, and PHI.
//   - A phone number is any international or local run of 9 to 15 digits with the usual
//     separators (spaces, dots, hyphens, brackets), unless it reads as a date or time. A
//     national id number is a 9 to 12 digit run after an identity label (national id, id
//     number, passport, social security, tax id).
//   - PHI is a health term and an identifier in the same sentence (45 CFR 160.103: health
//     information that identifies the individual). Business words (clinical, triage,
//     patient, admission, ward, discharge) are never health terms on their own. The whole
//     sentence is redacted. `phiSpans` is the pair rule on its own, for capture.
//   - Entropy is scored only beside a credential word or inside a `NAME=value`
//     assignment, and allowlisted shapes pass there too: episode ids, git SHAs, semver,
//     kebab slugs, ISO dates and times, UUIDs. URLs, paths, wiki-links and flags are never
//     scored.
//   - Every hit says its class, its action, where it is (offset, length, line, column) and
//     a suggestion. No hit ever carries the matched value, so a caller can print hits.
//
// CONTRACT
//   scrubText(s, opts)  -> { clean, hits, drop, refuse }   opts.ownTurn: the text is the owner's turn
//     refuse  a credential was found, or the scrub could not run (oversize, internal fault).
//     drop    refuse, or so little real content survives that a snippet is worthless.
//             Snippet callers (capture, recall, scan) skip on drop; the applier refuses on
//             refuse and otherwise writes `clean`.
//   scrubFields(list)   -> { clean:[...], hits, refuse }  per-field scrub of a note; a hit in
//                          a `fixed` field (a slug, a schema value) cannot be redacted, so it
//                          refuses.
//   formatHits(hits)    -> one printable line per distinct hit, never the value.
//   phiSpans(s, opts)   -> [{start, length}] sentences where a health term meets an identifier
//                          (a reference to the owner included; first person with opts.ownTurn).
//                          The owner's own health details are never saved.
//
// FAIL CLOSED: the module never throws; on any internal error it returns refuse and drop
// with an empty `clean`, so a scrub bug can never leak raw text.
//
// British English in prose/comments; American English in identifiers.

'use strict';

import { readConfig } from './nova-config.mjs';

// `[REDACTED:<class>]`: stable, greppable, carries none of the original characters.
function redactToken(klass) {
  return '[REDACTED:' + klass + ']';
}

// Luhn check: gates the card detector so only a checksum-valid candidate counts.
function luhnCheck(rawDigits) {
  const digits = String(rawDigits).replace(/[^\d]/g, '');
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  let alternate = false;
  for (let i = digits.length - 1; i >= 0; i--) {
    let n = digits.charCodeAt(i) - 48;
    if (n < 0 || n > 9) return false;
    if (alternate) {
      n *= 2;
      if (n > 9) n -= 9;
    }
    sum += n;
    alternate = !alternate;
  }
  return sum % 10 === 0;
}

// ---------------------------------------------------------------------------
// Classes: what refuses, and what Nova is told to do instead.
// ---------------------------------------------------------------------------
const CREDENTIAL_CLASSES = Object.freeze(['private-key', 'bearer-jwt', 'api-key', 'pan', 'high-entropy']);

const SUGGESTIONS = Object.freeze({
  'private-key': 'a private key is never stored: name the key and where it lives, not its contents',
  'bearer-jwt': 'a token is never stored: name the token and where it is kept, not its value',
  'api-key': 'a credential is never stored: name it and where it lives (for example a file under state/secrets/), not its value',
  'pan': 'a card number is never stored: name the card, or give its last four digits',
  'high-entropy': 'an opaque value beside a credential word or in NAME=value form reads as a secret: name it instead, or drop the credential word if it is only an id',
  'email': 'an email address was redacted: name the person or the role instead',
  'phone': 'a phone number was redacted: name the person instead',
  'national-id': 'an identity number was redacted: leave it out, or keep only its last four digits',
  'mrn': 'a medical record number was redacted: leave it out',
  'phi': 'a health detail beside a person\'s identifier was redacted: keep the business point and leave out who it concerns',
  'assignment-value': 'the word after a credential label was redacted: describe it without the "password:" or "token:" form',
  'oversize-input': 'the text is over 50,000 characters: save a shorter note',
  'scrub-error': 'the scrub failed, so nothing was kept: try again, and tell the owner if it repeats',
});

// ---------------------------------------------------------------------------
// Pattern detectors. Each entry: a global RegExp, its class, and `action` (refuse or
// redact). `luhn` gates card numbers; `check` gates any other candidate on its matched text;
// `group` redacts only that capture group; `assignment` marks the credential-label form,
// whose value decides between refuse and redact. Compiled once; a fault inside a scan is
// caught by scrubText and fails closed.
// ---------------------------------------------------------------------------

// A phone number, any country: an optional `+`, then digits with the usual separators. The
// candidate counts only with 9 to 15 digits (E.164's ceiling) and when it is not a date or a
// time, which share the shape.
const PHONE_RE = /(?<![\w+.-])\+?\d[\d \t().-]{7,}\d(?![\w])/g;
const DATE_LIKE_RE = /\d{4}[-./]\d{1,2}[-./]\d{1,2}|\d{1,2}[-./]\d{1,2}[-./]\d{4}|\d{1,2}:\d{2}/;
function phoneShaped(s) {
  const digits = s.replace(/\D/g, '').length;
  return digits >= 9 && digits <= 15 && !DATE_LIKE_RE.test(s);
}

// A national id number: a 9 to 12 digit run (spaces or hyphens allowed) after an identity
// label. Only the number is redacted, so the sentence still says what it was.
const NATIONAL_ID_RE = /\b(?:national\s+(?:id|insurance|identity)(?:\s+card)?|identity\s+(?:card|number|no\.?)|id\s+(?:card|number|no\.?)|passport|social\s+security|ssn|tax\s+(?:id|number|no\.?)|nin)\s*(?:no\.?|number|#)?\s*[:#-]?\s*(\d(?:[ -]?\d){8,11})(?!\d)/gi;
const CONTROL_A = [
  { klass: 'private-key', action: 'refuse', re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP |DSA |ENCRYPTED )?PRIVATE KEY-----/g },
  { klass: 'bearer-jwt', action: 'refuse', re: /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  { klass: 'bearer-jwt', action: 'refuse', re: /bearer\s+[A-Za-z0-9._-]{20,}/gi },
  { klass: 'api-key', action: 'refuse', re: /sk-[A-Za-z0-9]{16,}/g },
  { klass: 'api-key', action: 'refuse', re: /AKIA[0-9A-Z]{16}/g },            // AWS
  { klass: 'api-key', action: 'refuse', re: /AIza[0-9A-Za-z_-]{30,}/g },      // Google
  { klass: 'api-key', action: 'refuse', re: /gh[pousr]_[A-Za-z0-9]{30,}/g },  // GitHub
  { klass: 'api-key', action: 'refuse', re: /xox[baprs]-[A-Za-z0-9-]{10,}/g },// Slack
  // Credential label + value: `password: x`, `api_key=x`, `token:\n  x`. Passwords are often
  // low-entropy, so this form refuses whatever the value's entropy (see assignmentAction).
  { klass: 'api-key', action: 'refuse', assignment: true, re: /(?:api[_-]?key|secret|token|passwd|password|pwd)\s*[:=]\s*(\S{4,})/gi },
  { klass: 'email', action: 'redact', re: /[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/g },
  { klass: 'phone', action: 'redact', check: phoneShaped, re: PHONE_RE },
  { klass: 'national-id', action: 'redact', group: 1, re: NATIONAL_ID_RE },
  { klass: 'mrn', action: 'redact', re: /\bmrn\b\s*(?:no\.?|number|#)?\s*[:#-]?\s*[A-Za-z0-9-]{4,}/gi },
  { klass: 'pan', action: 'refuse', luhn: true, re: /\b(?:\d[ -]?){13,19}\b/g },
];

// A line that ends with a credential label and an empty or credential-shaped value: the
// value may wrap onto the following non-blank lines, which are swept too.
const ASSIGNMENT_KEY_RE = /(?:api[_-]?key|secret|token|passwd|password|pwd)\s*[:=]\s*(\S*)$/i;

// Values that are ids, not secrets, wherever they appear.
const ALLOWLIST = Object.freeze([
  /^e-[0-9a-f]{8}-[0-9a-f]{12}$/,                                        // episode id
  /^[0-9a-f]{7,40}$/,                                                    // git SHA
  /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/,          // semver
  /^[a-z0-9]+(?:-[a-z0-9]+)+$/,                                          // kebab slug
  /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/, // ISO date/time
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,    // UUID
]);

function isAllowlisted(value) {
  return ALLOWLIST.some((re) => re.test(value));
}

// After an explicit credential label, only shapes no credential takes pass: an episode id,
// a date or a version. A slug-shaped passphrase or a UUID-shaped token does not.
const ASSIGNMENT_ALLOWLIST = Object.freeze([ALLOWLIST[0], ALLOWLIST[2], ALLOWLIST[4]]);

// A plain word (`never`, `Done`) after a credential label is prose, not a password.
function isPlainWord(value) {
  return /^[A-Za-z][a-z]*$/.test(value);
}

// The credential-label form: an id value passes, a plain word is redacted, anything else
// is a credential and refuses.
function assignmentAction(value) {
  const v = trimPunctuation(value);
  if (ASSIGNMENT_ALLOWLIST.some((re) => re.test(v))) return null;
  if (isPlainWord(v)) return 'redact';
  return 'refuse';
}

// ---------------------------------------------------------------------------
// Entropy, in keyword or assignment context only.
// ---------------------------------------------------------------------------
const CREDENTIAL_WORD_RE = /^(?:api[_-]?key|apikey|key|keys|secret|secrets|token|tokens|password|passwords|passwd|pwd|passphrase|credential|credentials|auth|bearer|pat|sas|signature|sig)$/i;
const KEYWORD_WINDOW = 3;               // tokens after a credential word that count as its context
const ENTROPY_BITS_THRESHOLD = 3.5;     // bits/char (gitleaks' generic-key floor)
const ENTROPY_MIN_TOKEN_LEN = 12;

function shannonEntropy(token) {
  const len = token.length;
  if (len === 0) return 0;
  const freq = Object.create(null);
  for (let i = 0; i < len; i++) freq[token[i]] = (freq[token[i]] || 0) + 1;
  let entropy = 0;
  for (const ch in freq) {
    const p = freq[ch] / len;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

function characterClassCount(token) {
  let d = 0, l = 0, u = 0, s = 0;
  for (let i = 0; i < token.length; i++) {
    const c = token.charCodeAt(i);
    if (c >= 48 && c <= 57) d = 1;
    else if (c >= 97 && c <= 122) l = 1;
    else if (c >= 65 && c <= 90) u = 1;
    else s = 1;
  }
  return d + l + u + s;
}

// URLs, paths, wiki-links, markdown links and CLI flags are structure, never scored.
function looksStructural(token) {
  if (token.startsWith('-')) return true;
  if (/^\[\[.*\]\]$/.test(token)) return true;
  if (/^https?:\/\//i.test(token)) return true;
  if (/\//.test(token)) return true;
  if (/^[A-Za-z]:\\/.test(token)) return true;
  if (/\\/.test(token)) return true;
  if (/^\[.*\]\(.*\)$/.test(token)) return true;
  return false;
}

function isOpaque(value) {
  return value.length >= ENTROPY_MIN_TOKEN_LEN
    && !looksStructural(value)
    && /[0-9]/.test(value)
    && characterClassCount(value) >= 3
    && shannonEntropy(value) >= ENTROPY_BITS_THRESHOLD
    && !isAllowlisted(value);
}

function trimPunctuation(token) {
  return token.replace(/^[("'`<{[]+/, '').replace(/[)"'`>}\],.;:!?]+$/, '');
}

function entropyFindings(input) {
  const found = [];
  const tokens = [];
  const re = /\S+/g;
  let m;
  while ((m = re.exec(input)) !== null) tokens.push({ raw: m[0], start: m.index });
  let lastKeyword = -Infinity;
  for (let i = 0; i < tokens.length; i++) {
    const { raw, start } = tokens[i];
    const bare = trimPunctuation(raw);
    if (CREDENTIAL_WORD_RE.test(bare.replace(/[:=]+$/, ''))) { lastKeyword = i; continue; }
    // NAME=value: score the value. A credential label is the assignment detector's job.
    const assign = /^([A-Za-z_][\w.-]*)=(.+)$/.exec(bare);
    if (assign) {
      const value = trimPunctuation(assign[2]);
      if (isOpaque(value)) {
        const offset = start + raw.indexOf(assign[2]);
        found.push({ klass: 'high-entropy', action: 'refuse', start: offset, end: offset + value.length });
      }
      continue;
    }
    if (i - lastKeyword > KEYWORD_WINDOW) continue;
    if (isOpaque(bare)) {
      const offset = start + raw.indexOf(bare);
      found.push({ klass: 'high-entropy', action: 'refuse', start: offset, end: offset + bare.length });
    }
  }
  return found;
}

// ---------------------------------------------------------------------------
// PHI: a health term and an identifier in the same sentence.
// ---------------------------------------------------------------------------
// Health terms are conditions, treatments and measures. Words a health business uses every
// day (clinical, triage, patient, admission, ward, discharge, inpatient, outpatient) are not.
const HEALTH_TERMS = Object.freeze([
  'diagnosis', 'diagnoses', 'diagnosed', 'prognosis', 'prescription', 'prescribed', 'dosage',
  'hba1c', 'systolic', 'diastolic', 'icd-10', 'icd10', 'glucose', 'insulin', 'cholesterol',
  'biopsy', 'oncology', 'oncologist', 'cardiology', 'cardiologist', 'diabetes', 'diabetic',
  'hypertension', 'hypertensive', 'tumour', 'tumor', 'malignant', 'pathology', 'histology',
  'metastasis', 'metastatic', 'chemo', 'chemotherapy', 'radiotherapy', 'comorbid',
  'comorbidity', 'comorbidities', 'medication', 'medications', 'allergy', 'allergies',
  'allergic', 'vitals', 'symptom', 'symptoms', 'cancer', 'asthma', 'dementia', 'pregnancy',
  'pregnant', 'miscarriage', 'hiv', 'hepatitis', 'tuberculosis', 'dialysis', 'surgery',
  'psychiatric', 'depression', 'blood pressure',
]);
const HEALTH_RE = new RegExp(
  '\\b(?:' + HEALTH_TERMS.map(escapeRegExp).join('|') + ')\\b'
  + '|\\b\\d+(?:\\.\\d+)?\\s?(?:mg|mcg|ml|mmol(?:/l)?|iu)\\b'
  + '|\\bbp\\s*\\d{2,3}/\\d{2,3}\\b',
  'i');

// Identifiers (the Safe Harbor list, as far as text shows them): a titled or "patient"
// name, a national id or passport number, MRN, phone, email, and a date of birth. Doctors
// and professors are colleagues here, so Dr and Prof are not identifiers.
const phoneIn = (s) => [...s.matchAll(PHONE_RE)].some((m) => phoneShaped(m[0]));
const IDENTIFIER_RES = Object.freeze([
  /\b(?:Mr|Mrs|Ms|Mx|Miss|Sir|Dame|Lady|Lord)\.?\s+[A-Z][a-z]+/,
  /\b(?:[Pp]atient|[Pp]t\.?)\s+[A-Z][a-z]+/,
  /\bmrn\b/i,
  { test: phoneIn },
  /[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}/,
  /\b(?:national\s+(?:id|insurance|identity)|identity\s+(?:card|number)|id\s+(?:card|number|no\.?)|passport|social\s+security|ssn|nin)\s*(?:no\.?|number|#)?\s*[:#-]?\s*[A-Z0-9][A-Z0-9 -]{5,}/i,
  /\b(?:dob|d\.o\.b\.?|date of birth|born(?: on)?)\s*[:-]?\s*(?:\d{4}-\d{2}-\d{2}|\d{1,2}[/.-]\d{1,2}[/.-]\d{2,4}|\d{1,2}\s+[A-Z][a-z]+\s+\d{4})/i,
]);

// The owner's own health details are never saved, so a reference to the owner is an
// identifier too: their name (config/nova.json), and "the owner"/"Owner". First person counts
// only in the owner's own turn (`ownTurn`, which capture passes for their messages); in a note
// Nova writes, "I" is Nova.
function ownerRes() {
  const res = [/\bthe owner\b/i, /\bOwner\b/];
  const name = readConfig().ownerName;
  if (name) {
    for (const part of [name, ...name.split(/\s+/)].filter((p) => p.length >= 2)) {
      res.push(new RegExp(`\\b${escapeRegExp(part)}\\b`));
    }
  }
  return Object.freeze(res);
}
const OWNER_RES = ownerRes();
const FIRST_PERSON_RES = Object.freeze([/\bI\b/, /\b(?:my|me|mine|myself)\b/i]);

// Abbreviations whose full stop does not end a sentence.
const NO_BREAK_BEFORE_DOT = /(?:^|\s)(?:mr|mrs|ms|mx|dr|prof|st|no|pt|e\.g|i\.e|vs|d\.o\.b)$/i;

// A line break ends a sentence only before a blank line, a list item or a heading; a single
// wrapped line carries the sentence on.
const BREAKING_LINE_START = /^\s*(?:$|[-*•#>]|\d+[.)]\s)/;

// Sentences as [start, end) offsets on the original text, trimmed of surrounding space.
function sentences(text) {
  const out = [];
  let start = 0;
  const push = (s, e) => {
    while (s < e && /\s/.test(text[s])) s++;
    while (e > s && /\s/.test(text[e - 1])) e--;
    if (e > s) out.push([s, e]);
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '\n') {
      const eol = text.indexOf('\n', i + 1);
      const nextLine = text.slice(i + 1, eol === -1 ? text.length : eol);
      if (BREAKING_LINE_START.test(nextLine)) { push(start, i); start = i + 1; }
      continue;
    }
    if ((ch === '.' || ch === '!' || ch === '?') && (i + 1 === text.length || /\s/.test(text[i + 1]))) {
      if (ch === '.' && NO_BREAK_BEFORE_DOT.test(text.slice(Math.max(0, i - 6), i))) continue;
      push(start, i + 1);
      start = i + 1;
    }
  }
  push(start, text.length);
  return out;
}

// The identifier-plus-health pair rule, on its own: the sentences that carry both.
// `{ ownTurn: true }` when the text is the owner's own turn, so "I", "my" and "me" are the owner.
function phiSpans(text, { ownTurn = false } = {}) {
  const s = typeof text === 'string' ? text : String(text === null || text === undefined ? '' : text);
  const identifiers = [...IDENTIFIER_RES, ...OWNER_RES, ...(ownTurn ? FIRST_PERSON_RES : [])];
  const spans = [];
  for (const [a, b] of sentences(s)) {
    const sentence = s.slice(a, b);
    if (HEALTH_RE.test(sentence) && identifiers.some((re) => re.test(sentence))) {
      spans.push({ start: a, length: b - a });
    }
  }
  return spans;
}

// ---------------------------------------------------------------------------
// Thresholds.
// ---------------------------------------------------------------------------
// A snippet whose informative characters (non-whitespace, redaction tokens excluded) are
// 30% or less of the original's is too holey to read, so a snippet caller drops it.
const CONTENT_SURVIVAL_FLOOR = 0.30;
// Above this, the card-number digit-run scan can backtrack for tens of seconds on a
// numeric dump, so the scrub refuses without scanning. Callers cap their own input below it.
const MAX_SCRUB_INPUT = 50000;

// ---------------------------------------------------------------------------
// PUBLIC CONTRACT
// ---------------------------------------------------------------------------
function scrubText(s, { ownTurn = false } = {}) {
  try {
    const input = s === null || s === undefined ? '' : (typeof s === 'string' ? s : String(s));
    if (input.length === 0) return { clean: '', hits: [], drop: false, refuse: false };
    if (input.length > MAX_SCRUB_INPUT) {
      return { clean: '', hits: [hit(input, 'oversize-input', 'refuse', 0, input.length)], drop: true, refuse: true };
    }

    const found = [];

    // Pattern detectors, positions on the original text.
    for (const det of CONTROL_A) {
      det.re.lastIndex = 0;
      let m;
      while ((m = det.re.exec(input)) !== null) {
        if (m[0].length === 0) { det.re.lastIndex++; continue; }
        if (det.luhn && !luhnCheck(m[0])) continue;
        if (det.check && !det.check(m[0])) continue;
        if (det.group) {
          const g = m[det.group];
          const at = m.index + m[0].lastIndexOf(g);
          found.push({ klass: det.klass, action: det.action, start: at, end: at + g.length });
          continue;
        }
        if (det.assignment) {
          const action = assignmentAction(m[1]);
          if (action === null) continue;
          if (action === 'redact') {
            const v = trimPunctuation(m[1]);
            const at = m.index + m[0].lastIndexOf(m[1]);
            found.push({ klass: 'assignment-value', action, start: at, end: at + v.length });
            continue;
          }
        }
        found.push({ klass: det.klass, action: det.action, start: m.index, end: m.index + m[0].length });
      }
    }

    // A number after an identity label is a national id, not a phone number, though it has
    // the shape of one.
    const ids = found.filter((f) => f.klass === 'national-id');
    for (let i = found.length - 1; i >= 0; i--) {
      const f = found[i];
      if (f.klass === 'phone' && ids.some((d) => d.start < f.end && f.start < d.end)) found.splice(i, 1);
    }

    // A credential value wrapped onto the lines after its label.
    found.push(...wrappedAssignmentFindings(input));

    // PHI pairs, then entropy in keyword or assignment context.
    for (const p of phiSpans(input, { ownTurn })) found.push({ klass: 'phi', action: 'redact', start: p.start, end: p.start + p.length });
    found.push(...entropyFindings(input));

    // Hits: one per distinct finding, in text order.
    const seen = new Set();
    const hits = [];
    for (const f of found.sort((x, y) => x.start - y.start || y.end - x.end)) {
      const key = `${f.klass}:${f.start}:${f.end}`;
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push(hit(input, f.klass, f.action, f.start, f.end - f.start));
    }

    const clean = redactSpans(input, found);
    const refuse = hits.some((h) => h.action === 'refuse');
    let drop = refuse;
    if (!drop && hits.length > 0) {
      const originalReal = stripWhitespace(input).length;
      const survivingReal = stripWhitespace(stripRedactTokens(clean)).length;
      if (originalReal > 0 && survivingReal / originalReal <= CONTENT_SURVIVAL_FLOOR) drop = true;
    }
    return { clean, hits, drop, refuse };
  } catch (_err) {
    return { clean: '', hits: [{ class: 'scrub-error', action: 'refuse', start: 0, length: 0, line: 1, column: 1, suggestion: SUGGESTIONS['scrub-error'] }], drop: true, refuse: true };
  }
}

function scrubOrDrop(s) {
  const r = scrubText(s);
  return r.drop ? null : r.clean;
}

// A note, field by field. Each entry: { field, text, fixed }. A redactable field comes back
// redacted in `clean` (same order); a hit in a fixed field refuses, because a slug or a
// schema value cannot hold a redaction token. Positions are within each field's own text.
function scrubFields(entries) {
  const clean = [];
  const hits = [];
  let refuse = false;
  for (const e of Array.isArray(entries) ? entries : []) {
    const r = scrubText(e && e.text);
    for (const h of r.hits) {
      const out = { ...h, field: e.field };
      if (e.fixed && out.action !== 'refuse') {
        out.action = 'refuse';
        out.suggestion = `the ${e.field} cannot hold a redaction: choose one without this ${h.class}`;
      }
      hits.push(out);
    }
    if (r.refuse || (e.fixed && r.hits.length > 0)) refuse = true;
    clean.push(r.clean);
  }
  return { clean, hits, refuse };
}

// `<class> in <field> at line L, col C (<redacted|refused>): <suggestion>`, one per distinct
// hit, joined with "; ". The value is never part of a hit, so it cannot be printed.
function formatHits(hits) {
  const lines = [];
  for (const h of Array.isArray(hits) ? hits : []) {
    const where = `${h.field ? ` in ${h.field}` : ''} at line ${h.line}, col ${h.column}`;
    const line = `${h.class}${where} (${h.action === 'refuse' ? 'refused' : 'redacted'}): ${h.suggestion}`;
    if (!lines.includes(line)) lines.push(line);
  }
  return lines.join('; ');
}

// ---------------------------------------------------------------------------
// small internal helpers
// ---------------------------------------------------------------------------
function hit(input, klass, action, start, length) {
  const before = input.slice(0, start);
  const line = before.split('\n').length;
  const column = start - before.lastIndexOf('\n');
  return { class: klass, action, start, length, line, column, suggestion: SUGGESTIONS[klass] || 'leave this value out' };
}

// A label line with an empty or credential-shaped value: sweep the first token of each
// following non-blank line (the wrapped value). Positions on the original text.
function wrappedAssignmentFindings(input) {
  const found = [];
  const lines = input.split('\n');
  let offset = 0;
  const offsets = lines.map((l) => { const o = offset; offset += l.length + 1; return o; });
  let i = 0;
  while (i < lines.length) {
    const m = ASSIGNMENT_KEY_RE.exec(lines[i]);
    if (!m || (m[1] && assignmentAction(m[1]) !== 'refuse')) { i++; continue; }
    let j = i + 1;
    while (j < lines.length && lines[j].trim() !== '') {
      const lead = lines[j].match(/^\s*/)[0].length;
      const tok = lines[j].slice(lead).split(/\s/)[0];
      if (tok.length >= 4) {
        const action = assignmentAction(tok);
        if (action !== null) {
          const v = action === 'redact' ? trimPunctuation(tok) : tok;
          found.push({ klass: action === 'redact' ? 'assignment-value' : 'api-key', action, start: offsets[j] + lead, end: offsets[j] + lead + v.length });
        }
      }
      j++;
    }
    i = j;
  }
  return found;
}

// Replace each merged run of overlapping findings with one token. A run takes a refusing
// class if it has one, else the class of its widest finding.
function redactSpans(input, found) {
  if (found.length === 0) return input;
  const sorted = [...found].sort((a, b) => a.start - b.start || b.end - a.end);
  const runs = [];
  for (const f of sorted) {
    const last = runs[runs.length - 1];
    if (last && f.start < last.end) {
      last.end = Math.max(last.end, f.end);
      last.members.push(f);
    } else {
      runs.push({ start: f.start, end: f.end, members: [f] });
    }
  }
  let out = '';
  let at = 0;
  for (const r of runs) {
    const refusing = r.members.find((f) => f.action === 'refuse');
    const widest = r.members.reduce((a, b) => (b.end - b.start > a.end - a.start ? b : a));
    out += input.slice(at, r.start) + redactToken((refusing || widest).klass);
    at = r.end;
  }
  return out + input.slice(at);
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripRedactTokens(s) {
  return s.replace(/\[REDACTED:[a-z-]+\]/g, '');
}

function stripWhitespace(s) {
  return s.replace(/\s+/g, '');
}

// ---------------------------------------------------------------------------
// Exports — public contract first, detector tables for unit tests.
// ---------------------------------------------------------------------------
export { scrubText, scrubOrDrop, scrubFields, formatHits, phiSpans, CREDENTIAL_CLASSES, HEALTH_TERMS };
// Exposed for tests only — NOT part of the stable call contract.
export const __detectors = Object.freeze({
  CONTROL_A,
  luhnCheck,
  shannonEntropy,
  characterClassCount,
  redactToken,
  thresholds: Object.freeze({
    CONTENT_SURVIVAL_FLOOR,
    ENTROPY_BITS_THRESHOLD,
    ENTROPY_MIN_TOKEN_LEN,
    KEYWORD_WINDOW,
    MAX_SCRUB_INPUT,
  }),
});
