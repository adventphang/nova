// memory-episodes.mjs — the one episode parser (formats §11.4).
//
// Episode files (`<store>/episodic/<YYYY-MM-DD>.md`) are written by capture.mjs alone, from the
// owner's authenticated turns. Quote anchoring reads them here, as do /recall and the
// missed-save detector.
//
// A header counts only at the start of the file or after a blank line, because capture writes a
// blank line between episodes, and capture escapes every body line that starts `## `, so a
// header-shaped line inside a body never opens an episode of its own.
//
// Exports:
//   parseEpisodes(text) -> [{ ts, prov, channel, id, owner, nova }]
//     owner: the owner's side, the `Owner:` text up to the `Nova:` line.
//     nova: Nova's side, from the `Nova:` line up to the `session:` line. Only the owner's side
//     anchors a ruling; /recall searches both.
//   readEpisodes(dir) -> the episodes of every top-level `*.md` in `dir`, in file-name order
//   findEpisodes(dir, id) -> every episode whose header carries that id
//
// British English in prose and comments; American English in identifiers.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const HEADER_RE = /^## (\S+)  \[prov:([^\]\s]+)\] \[channel:([^\]\s]+)\] \[id:(e-[^\]\s]+)\]\s*$/;

function headerAt(lines, i) {
  if (i > 0 && lines[i - 1].trim() !== '') return null;
  const m = HEADER_RE.exec(lines[i]);
  return m ? { ts: m[1], prov: m[2], channel: m[3], id: m[4] } : null;
}

// The owner's side: the text after `Owner: ` up to the first unescaped `Nova:` line.
function ownerSide(body) {
  if (body.length === 0 || !body[0].startsWith('Owner:')) return '';
  const out = [body[0].slice('Owner:'.length).replace(/^ /, '')];
  for (const line of body.slice(1)) {
    if (line.startsWith('Nova:') || line.startsWith('session:')) break;
    out.push(line);
  }
  return out.join('\n').trim();
}

// Nova's side: the text after the first unescaped `Nova: ` up to the `session:` line.
function novaSide(body) {
  const at = body.findIndex((line) => line.startsWith('Nova:'));
  if (at === -1) return '';
  const out = [body[at].slice('Nova:'.length).replace(/^ /, '')];
  for (const line of body.slice(at + 1)) {
    if (line.startsWith('session:')) break;
    out.push(line);
  }
  return out.join('\n').trim();
}

export function parseEpisodes(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const heads = [];
  for (let i = 0; i < lines.length; i++) {
    const h = headerAt(lines, i);
    if (h) heads.push({ ...h, at: i });
  }
  return heads.map((h, k) => {
    const end = k + 1 < heads.length ? heads[k + 1].at : lines.length;
    const body = lines.slice(h.at + 1, end);
    const { at, ...rest } = h;
    return { ...rest, owner: ownerSide(body), nova: novaSide(body) };
  });
}

export function readEpisodes(dir) {
  let names = [];
  try {
    names = readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.md'))
      .map((e) => e.name)
      .sort();
  } catch { return []; }
  const out = [];
  for (const name of names) {
    let text = '';
    try { text = readFileSync(join(dir, name), 'utf8'); } catch { continue; }
    out.push(...parseEpisodes(text));
  }
  return out;
}

export function findEpisodes(dir, id) {
  return readEpisodes(dir).filter((e) => e.id === id);
}
