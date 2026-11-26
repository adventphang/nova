// nest-check.mjs: mechanical proof that nested work really ran as separate agents.
//
// The harness writes, per subagent, <session>/subagents/agent-<agentId>.meta.json. This helper
// reads those files (never the .jsonl transcripts) and checks the children of one parent:
// spawnDepth is the parent's plus one, finished is true, agentType is in the allowed set, and at
// least --expect of them passed. It is READ-ONLY: it writes nothing and uses no network.
//
// Fail closed: the meta format is undocumented, so an unparseable file, a missing parent meta,
// a missing or non-number spawnDepth, or a missing `finished` (= still running) is a problem,
// never a pass and never a fallback.
//
// Necessary, not sufficient: it proves N finished children of the right type ran under the
// parent, not that the claimed work was theirs.
//
// Usage:
//   node state/hooks/nest-check.mjs --parent <agentId|main> | --tool-use-id <toolu_...>
//        [--session-dir <abs path>] [--expect <n>] [--type <agentType>]... [--list-tree]
// The parent id comes from the main session's OWN spawn result (agentId) or the toolUseId of her spawn call,
// never from the orchestrator's hand-back. Only the literal `--parent main` is the main session.
// Prints one JSON line {ok, parent, children, descendants, problems}. Exit 0 ok, 1 a check
// failed, 2 usage or read error. --list-tree is the same scan with the checks skipped.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { transcriptDirFor, mainRepoDir } from './nova-config.mjs';

const IS_ENTRYPOINT =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

// Claude Code's per-project folder for the main checkout; each session's subagent metas live under it.
const projectDir = () => transcriptDirFor(mainRepoDir()).replace(/\\/g, '/');
const MAX_DEPTH = 5;
const META_RE = /^agent-(.+)\.meta\.json$/;

export class UsageError extends Error {}

function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// Read every agent-*.meta.json in <sessionDir>/subagents. Returns {metas: Map, problems}.
export function loadMetas(sessionDir) {
  const dir = join(sessionDir, 'subagents');
  let names;
  try {
    names = readdirSync(dir);
  } catch (e) {
    throw new UsageError(`cannot read ${dir}: ${e.code || e.message}`);
  }
  const metas = new Map();
  const problems = [];
  for (const name of names.sort()) {
    const m = META_RE.exec(name);
    if (!m) continue;
    const agentId = m[1];
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(join(dir, name), 'utf8'));
    } catch (e) {
      problems.push(`${name}: unreadable or malformed JSON`);
      continue;
    }
    if (!isObj(parsed)) {
      problems.push(`${name}: not a JSON object`);
      continue;
    }
    metas.set(agentId, parsed);
  }
  return { metas, problems };
}

function describe(agentId, meta) {
  return {
    agentId,
    agentType: typeof meta.agentType === 'string' ? meta.agentType : null,
    model: typeof meta.model === 'string' ? meta.model : null,
    spawnDepth: typeof meta.spawnDepth === 'number' ? meta.spawnDepth : null,
    finished: meta.finished === true,
    description: typeof meta.description === 'string' ? meta.description : '',
    parentAgentId: typeof meta.parentAgentId === 'string' ? meta.parentAgentId : null,
  };
}

// opts: {sessionDir, parent, toolUseId, expect, types, listTree}
export function nestCheck(opts) {
  const { metas, problems } = loadMetas(opts.sessionDir);
  const checks = !opts.listTree;

  // Resolve the parent.
  let parentId;
  let parentDepth = null;
  if (opts.parent === 'main') {
    parentId = 'main';
    parentDepth = 0;
  } else {
    if (opts.toolUseId) {
      const hits = [...metas].filter(([, m]) => m.toolUseId === opts.toolUseId).map(([id]) => id);
      if (hits.length !== 1) {
        problems.push(`tool-use-id matches ${hits.length} meta files, need exactly 1`);
        parentId = null;
      } else {
        parentId = hits[0];
      }
    } else {
      parentId = opts.parent;
    }
    if (parentId !== null) {
      const pm = metas.get(parentId);
      if (!pm) {
        problems.push(`parent ${parentId}: no parseable meta file`);
      } else if (typeof pm.spawnDepth !== 'number' || !Number.isFinite(pm.spawnDepth)) {
        problems.push(`parent ${parentId}: spawnDepth missing or not a number`);
      } else {
        parentDepth = pm.spawnDepth;
      }
    }
  }

  // Index children by parent. A non-string parentAgentId cannot be attributed: a problem.
  const byParent = new Map();
  for (const [id, m] of metas) {
    if ('parentAgentId' in m && typeof m.parentAgentId !== 'string') {
      problems.push(`${id}: parentAgentId present but not a string`);
      continue;
    }
    const key = 'parentAgentId' in m ? m.parentAgentId : 'main';
    if (!byParent.has(key)) byParent.set(key, []);
    byParent.get(key).push(id);
  }

  // Walk the tree under the parent, with a cycle guard and a depth cap.
  const children = [];
  const descendants = [];
  const seen = new Set([parentId]);
  const walk = (pid, level) => {
    for (const id of byParent.get(pid) || []) {
      if (seen.has(id)) {
        problems.push(`cycle: ${id} reached twice under ${parentId}`);
        continue;
      }
      seen.add(id);
      const d = describe(id, metas.get(id));
      (level === 1 ? children : descendants).push(d);
      if (level >= MAX_DEPTH) {
        if ((byParent.get(id) || []).length) problems.push(`depth cap ${MAX_DEPTH} reached below ${id}`);
        continue;
      }
      walk(id, level + 1);
    }
  };
  if (parentId !== null) walk(parentId, 1);

  let passing = 0;
  if (checks) {
    const types = opts.types || [];
    for (const c of children) {
      const m = metas.get(c.agentId);
      const bad = [];
      if (typeof m.spawnDepth !== 'number' || !Number.isFinite(m.spawnDepth)) {
        bad.push('spawnDepth missing or not a number');
      } else if (parentDepth !== null && m.spawnDepth !== parentDepth + 1) {
        bad.push(`spawnDepth ${m.spawnDepth}, expected ${parentDepth + 1}`);
      }
      if (!('finished' in m)) bad.push('finished missing (still running or unknown)');
      else if (m.finished !== true) bad.push('not finished');
      if (typeof m.agentType !== 'string' || !m.agentType) bad.push('agentType missing');
      else if (types.length && !types.includes(m.agentType)) bad.push(`agentType ${m.agentType} not allowed`);
      if (bad.length) problems.push(`child ${c.agentId}: ${bad.join('; ')}`);
      else passing += 1;
    }
    if (opts.expect !== undefined && passing < opts.expect) {
      problems.push(`expected at least ${opts.expect} passing children, found ${passing}`);
    }
  }

  return { ok: problems.length === 0, parent: parentId ?? opts.toolUseId ?? null, children, descendants, problems };
}

export function parseArgs(argv, env = process.env) {
  const o = { types: [] };
  const need = (i, flag) => {
    if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) throw new UsageError(`${flag} needs a value`);
    return argv[i + 1];
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--parent') { o.parent = need(i, a); i += 1; }
    else if (a === '--tool-use-id') { o.toolUseId = need(i, a); i += 1; }
    else if (a === '--session-dir') { o.sessionDir = need(i, a); i += 1; }
    else if (a === '--type') { o.types.push(need(i, a)); i += 1; }
    else if (a === '--expect') {
      const v = need(i, a); i += 1;
      if (!/^\d+$/.test(v)) throw new UsageError('--expect needs a non-negative integer');
      o.expect = Number(v);
    } else if (a === '--list-tree') o.listTree = true;
    else throw new UsageError(`unknown argument ${a}`);
  }
  if (o.parent && o.toolUseId) throw new UsageError('give --parent or --tool-use-id, not both');
  if (!o.parent && !o.toolUseId) throw new UsageError('--parent <agentId|main> or --tool-use-id is required');
  if (o.toolUseId && !/^toolu_[A-Za-z0-9_]+$/.test(o.toolUseId)) throw new UsageError('--tool-use-id must look like toolu_...');
  if (o.parent && o.parent !== 'main' && !/^[A-Za-z0-9_-]+$/.test(o.parent)) throw new UsageError('--parent is not a valid agent id');
  if (!o.sessionDir) {
    const sid = env.CLAUDE_CODE_SESSION_ID;
    if (!sid || !/^[A-Za-z0-9-]+$/.test(sid)) throw new UsageError('no --session-dir and no usable CLAUDE_CODE_SESSION_ID');
    o.sessionDir = `${projectDir()}/${sid}`;
  }
  return o;
}

export function run(argv, env = process.env) {
  try {
    const result = nestCheck(parseArgs(argv, env));
    return { code: result.ok ? 0 : 1, out: JSON.stringify(result) };
  } catch (e) {
    if (e instanceof UsageError) {
      return { code: 2, out: JSON.stringify({ ok: false, parent: null, children: [], descendants: [], problems: [e.message] }) };
    }
    throw e;
  }
}

if (IS_ENTRYPOINT) {
  const { code, out } = run(process.argv.slice(2));
  process.stdout.write(`${out}\n`);
  process.exitCode = code;
}
