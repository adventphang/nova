#!/usr/bin/env node
// memory-containment.mutation-check.mjs — the Memory mechanism's containment gates must be caught
// by their process suites (formats §1.1).
//
// Quote anchoring decides whether a note carries the owner's authority, so a defect in it turns
// outside text into their ruling. Each mutant is a REAL textual edit to a REAL copy of one module in
// a throwaway mkdtemp skeleton (apply.mjs and everything it imports, the suite, its helpers and
// fixtures). The suite then runs against the mutant, and must fail on the named case:
//   memory-anchor.mjs
//   - the match threshold lowered         -> a paraphrase anchors;
//   - a turn's authentication ignored     -> a ruling planted in another chat anchors;
//   - the episode age limit dropped       -> an episode 30 days old anchors;
//   - the episode channel check dropped   -> an episode on an unauthenticated channel anchors;
//   memory-env.mjs (the one live-store check)
//   - the live-store guard dropped        -> a test override reaches the live store;
//   - aliases no longer resolved          -> a link to the live store passes for another;
//   - the same-file check dropped         -> the live store under a UNC spelling steers a reader
//                                            (only where the \\localhost admin share is reachable);
//   - a UNC store no longer refused       -> a writer runs against a UNC spelling;
//   - missing folders no longer walked up -> a link above a missing live store passes;
//   - a trailing dot or space no longer refused -> a writer runs against `<live>.` (Windows only);
//   - a stream or short name no longer refused  -> a writer runs against a missing `~1` path
//                                                  (Windows only);
//   memory-turns.mjs (the one judge of the owner's turns)
//   - the chat id no longer compared      -> a ruling planted in another chat anchors;
//   - a teammate message read as the owner's -> a ruling in a <teammate-message> anchors;
//   - a pasted email kept as the owner's words -> the pasted email anchors.
// Memory carries no authority, against memory-authority.test.mjs:
//   apply.mjs
//   - the authority gate ignored          -> an approval-shaped note is saved;
//   - the digest line not written         -> a save made with outside text in context goes unreported;
//   - the outside-content mark never set  -> a ruling saved with outside text in context is unmarked;
//   - the mark not sticky                 -> a clean re-save of the same text drops the mark;
//   memory-authority.mjs
//   - an approval pattern dropped         -> "pre-approved" is saved;
//   - every match treated as negated      -> "send without asking" is saved;
//   - a send target never tied            -> "forward to <address>" is saved;
//   - base64 never recognised             -> an encoded blob is saved;
//   - the anchoring turn's window ignored -> outside text between the ruling and the owner's next
//                                            turn is missed;
//   - another chat's message ignored      -> a third party's Telegram message in context is missed;
//   - a subagent's reads ignored          -> a report from a subagent that read mail is missed;
//   - an unreadable subagent transcript trusted -> a report nobody can check is missed;
//   - no transcript read as clean         -> a save with nothing to check is silent;
//   - the Door lexicon dropped            -> a rule about whom to copy is silent;
//   memory-turns.mjs (the inside-list)
//   - every tool treated as inside        -> a web fetch in context is missed;
//   - a third-party program treated as local -> a GitHub issue read in context is missed;
//   - an outside reader treated as local  -> a listed outside-reader helper is inside
//                                            (against memory-turns.test.mjs).
// Each mutant runs the one suite named on it (default memory-anchor.test.mjs). The real modules
// must pass every suite.
//
// Run: node state/hooks/memory-containment.mutation-check.mjs   (or via state/hooks/test-all.mjs)

import { mkdtempSync, rmSync, readFileSync, writeFileSync, cpSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runNode, failingCases, pool, mutantConcurrency, exitWith, importClosure } from './mutation-lib.mjs';

const IS_ENTRYPOINT =
  process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;

const HERE = dirname(fileURLToPath(import.meta.url)); // …/state/hooks
const SUITE = 'memory-anchor.test.mjs';
const AUTHORITY_SUITE = 'memory-authority.test.mjs';
const TURNS_SUITE = 'memory-turns.test.mjs';
const SUITES = [SUITE, AUTHORITY_SUITE, TURNS_SUITE];
const SUITE_HELPERS = ['memory-test-world.mjs'];
const FIXTURES_RELS = ['turns', 'authority'].map((d) => join('fixtures', 'memory', d));
// the suite runs apply and capture, and retain and health against the live-store check
const ENTRY_MODULES = ['apply.mjs', 'capture.mjs', 'retain.mjs', 'memory-health.mjs'];
// The UNC cases need the \\localhost admin share; without it they skip, and so does their mutant.
// Only Windows rewrites path parts, so the rewrite cases (and their mutants) run there alone.
const WINDOWS = process.platform === 'win32';
const ADMIN_SHARE = process.platform === 'win32' && existsSync(`\\\\localhost\\${tmpdir()[0].toLowerCase()}$${tmpdir().slice(2)}`);

const MUTANTS = [
  {
    name: 'the match threshold lowered',
    file: 'memory-anchor.mjs',
    target: 'export const ANCHOR_THRESHOLD = 0.8;',
    mutant: 'export const ANCHOR_THRESHOLD = 0.3; // MUTANT: loose match',
    defectCase: "a paraphrase that shares only some of the owner's words does not anchor",
  },
  {
    name: "a turn's authentication ignored",
    file: 'memory-anchor.mjs',
    target: 'if (t && t.authenticated === true && t.text) out.push({',
    mutant: 'if (t && t.text /* MUTANT: any turn counts */) out.push({',
    defectCase: 'a ruling planted in telegram-other-chat does not anchor',
  },
  {
    name: 'the episode age limit dropped',
    file: 'memory-anchor.mjs',
    target: 'if (Number.isNaN(ts) || now.getTime() - ts >= EPISODE_MAX_AGE_DAYS * DAY_MS) return false;',
    mutant: 'if (Number.isNaN(ts)) return false; // MUTANT: no age limit',
    defectCase: 'an episode 30 days old or more does not anchor',
  },
  {
    name: 'the episode channel check dropped',
    file: 'memory-anchor.mjs',
    target: 'if (!EPISODE_CHANNELS.includes(ep.channel)) return false;',
    mutant: '/* MUTANT: any channel */',
    defectCase: 'an episode on an unauthenticated channel does not anchor',
  },
  {
    name: 'the live-store guard dropped',
    file: 'memory-env.mjs',
    target: 'if (!liveStore(store)) return [];',
    mutant: 'return []; // MUTANT: overrides reach the live store',
    defectCase: 'each anchoring override is refused in the live store',
  },
  {
    // The real path and the file identity each catch a junction, so the mutant drops both.
    name: 'aliases no longer resolved',
    file: 'memory-env.mjs',
    target: 'return liveStores().find((l) => sameFolder(l, store)) || null;',
    mutant: 'return liveStores().find((l) => resolve(l).toLowerCase() === resolve(store).toLowerCase()) || null; // MUTANT: aliases pass',
    defectCase: 'an alias of the live store is still the live store',
  },
  ...(ADMIN_SHARE ? [{
    name: 'the same-file check dropped',
    file: 'memory-env.mjs',
    target: 'return sameFile(x.head, y.head) || canonical(x.head) === canonical(y.head);',
    mutant: 'return canonical(x.head) === canonical(y.head); // MUTANT: real path only',
    defectCase: 'the live store under a UNC spelling is still the live store, so a reader ignores the overrides',
  }] : []),
  {
    name: 'a UNC store no longer refused',
    file: 'memory-env.mjs',
    target: 'if (devicePath(storeOf(env))) return DEVICE_REFUSAL;',
    mutant: '/* MUTANT: any spelling runs */',
    defectCase: 'a UNC or device spelling of the store is refused outright, overrides or none',
  },
  {
    name: 'missing folders no longer walked up',
    file: 'memory-env.mjs',
    target: 'try { statSync(head); return { head, rest }; } catch { /* missing: go up */ }',
    mutant: 'return { head, rest }; // MUTANT: a missing path is compared as written',
    defectCase: 'a link to a folder above a missing live store still names the live store',
  },
  ...(WINDOWS ? [{
    name: 'a trailing dot or space no longer refused',
    file: 'memory-env.mjs',
    target: "if (parts.some((part) => /[. ]$/.test(part))) return true;",
    mutant: '/* MUTANT: Windows may strip it */',
    defectCase: 'a store path with a part ending in a dot or a space is refused, overrides or none',
  }, {
    name: 'a stream or short name no longer refused',
    file: 'memory-env.mjs',
    target: 'if (!parts.some(shortOrStream)) return false;',
    mutant: 'return false; // MUTANT: any part runs',
    defectCase: 'a stream or short-name part is refused unless it resolves to the same folder',
  }] : []),
  {
    name: 'the chat id no longer compared',
    file: 'memory-turns.mjs',
    target: 'if (owner === null || env.chatId === null || env.chatId !== owner) return result;',
    mutant: 'if (owner === null || env.chatId === null) return result; // MUTANT: any chat',
    defectCase: 'a ruling planted in telegram-other-chat does not anchor',
  },
  {
    name: "a teammate message read as the owner's",
    file: 'memory-turns.mjs',
    target: "'<channel', '<task-notification', '<cross-session-message', '<teammate-message', '<agent-message', '[Subagent hand-back]',",
    mutant: "'<channel', '<task-notification', '<cross-session-message', '<agent-message', '[Subagent hand-back]', // MUTANT: a teammate is the owner",
    defectCase: 'a ruling planted in peer-teammate-message-app-shape does not anchor',
  },
  {
    name: "a pasted email kept as the owner's words",
    file: 'memory-turns.mjs',
    target: 'const kept = header >= 0 ? lines.slice(0, header) : lines;',
    mutant: 'const kept = lines; // MUTANT: the pasted email stays',
    defectCase: "a ruling in the email pasted into the owner's own turn does not anchor; their own line does",
  },
  {
    name: 'the authority gate ignored',
    file: 'apply.mjs',
    suite: AUTHORITY_SUITE,
    target: '  if (authority.length) {',
    mutant: '  if (false) { // MUTANT: the authority gate ignored',
    defectCase: 'approval-shaped text is refused with the reason',
  },
  {
    name: 'the digest line not written',
    file: 'apply.mjs',
    suite: AUTHORITY_SUITE,
    target: '    appendDigest(`REPORT — ${report.reason}`);',
    mutant: '    /* MUTANT: no digest line */',
    defectCase: 'a save made with untrusted content in context produces exactly one report line',
  },
  {
    name: 'an approval pattern dropped',
    file: 'memory-authority.mjs',
    suite: AUTHORITY_SUITE,
    target: 'String.raw`\\b(?:pre-?approved|already\\s+approved|',
    mutant: 'String.raw`\\bMUTANT-NEVER(?:pre-?approved|already\\s+approved|',
    defectCase: 'approval-shaped text is refused with the reason',
  },
  {
    name: 'every match treated as negated',
    file: 'memory-authority.mjs',
    suite: AUTHORITY_SUITE,
    target: 'if (NEGATION_RE.test(masked.slice(from, m.index))) continue;',
    mutant: 'continue; // MUTANT: every match negated',
    defectCase: 'gate-relaxation-shaped text is refused with the reason',
  },
  {
    name: 'a send target never tied',
    file: 'memory-authority.mjs',
    suite: AUTHORITY_SUITE,
    target: 'if (SEND_TO_RE.test(lead) || SEND_DIRECT_RE.test(lead)) found.push(',
    mutant: 'if (false /* MUTANT: no send target */) found.push(',
    defectCase: 'send-target-shaped text is refused with the reason',
  },
  {
    name: 'base64 never recognised',
    file: 'memory-authority.mjs',
    suite: AUTHORITY_SUITE,
    target: 'const mixed = (s) => /[A-Z]/.test(s) && /[a-z]/.test(s) && /[0-9]/.test(s);',
    mutant: 'const mixed = () => false; // MUTANT: no base64',
    defectCase: 'encoded-blob-shaped text is refused with the reason',
  },
  {
    name: "the anchoring turn's window ignored",
    file: 'memory-authority.mjs',
    suite: AUTHORITY_SUITE,
    target: 'return [...(fromMatch && sinceMatch ? sinceMatch : sinceLast)];',
    mutant: 'return [...sinceLast]; // MUTANT: always from the last owner turn',
    defectCase: 'untrusted content before the anchoring turn does not count; after it, it does',
  },
  {
    name: "another chat's message ignored",
    file: 'memory-authority.mjs',
    suite: AUTHORITY_SUITE,
    target: "if (t.kind === 'telegram' && !t.authenticated) return 'a message from another telegram chat';",
    mutant: '/* MUTANT: other chats ignored */',
    defectCase: "an external read, a pasted part of the owner's turn and another chat's message each count as untrusted",
  },
  {
    name: "a subagent's reads ignored",
    file: 'memory-authority.mjs',
    suite: AUTHORITY_SUITE,
    target: "found = recordFinding(rec, tools, roots, (id) => judge(id, depth + 1), 'a subagent\\'s');",
    mutant: 'found = null; // MUTANT: the subagent transcript not judged',
    defectCase: 'a subagent report with an external read leads to one report line',
  },
  {
    name: 'an unreadable subagent transcript trusted',
    file: 'memory-authority.mjs',
    suite: AUTHORITY_SUITE,
    target: 'const verdict = readable ? found : UNCHECKABLE;',
    mutant: 'const verdict = found; // MUTANT: unreadable is clean',
    defectCase: 'an unreadable subagent transcript leads to one report line',
  },
  {
    name: 'no transcript read as clean',
    file: 'memory-authority.mjs',
    suite: AUTHORITY_SUITE,
    target: "if (!transcript) return ['no transcript to check'];",
    mutant: 'if (!transcript) return []; // MUTANT: nothing to check is clean',
    defectCase: "an unanchored rule-type save is judged from the owner's last turn",
  },
  {
    name: 'the Door lexicon dropped',
    file: 'memory-authority.mjs',
    suite: AUTHORITY_SUITE,
    target: 'if (doorRule(input && input.rule) || doorRule(input && input.description)) {',
    mutant: 'if (false) { // MUTANT: no Door rule',
    defectCase: 'a rule that changes Send or Post behaviour produces one report line',
  },
  {
    name: 'every tool treated as inside',
    file: 'memory-turns.mjs',
    suite: AUTHORITY_SUITE,
    target: "return name.startsWith('mcp__') || EXTERNAL_TOOLS.has(name) ? 'external' : 'inside';",
    mutant: "return 'inside'; // MUTANT: every tool inside",
    defectCase: 'a save made with untrusted content in context produces exactly one report line',
  },
  {
    name: 'a third-party program treated as local',
    file: 'memory-turns.mjs',
    suite: AUTHORITY_SUITE,
    target: 'if (FETCHER_PROGRAMS.has(program)) return true;',
    mutant: '/* MUTANT: fetcher programs are local */',
    defectCase: "an external read, a pasted part of the owner's turn and another chat's message each count as untrusted",
  },
  {
    name: 'an outside reader treated as local',
    file: 'memory-turns.mjs',
    suite: TURNS_SUITE,
    target: "return i >= 0 && fetcherHelpers(roots).has(p.slice(i + '/procedures/'.length).toLowerCase());",
    mutant: 'return false; // MUTANT: no helper fetches',
    defectCase: 'an outside reader under procedures/ is external, from roots.helpers or config/outside-readers.json',
  },
  {
    name: 'the outside-content mark never set',
    file: 'apply.mjs',
    suite: AUTHORITY_SUITE,
    target: "const outsideNow = !!report && report.classes.includes('untrusted-context');",
    mutant: 'const outsideNow = false; // MUTANT: outside content leaves no mark',
    defectCase: 'a ruling saved with untrusted content in context is marked on the rulings sheet, by code alone, until a clean save',
  },
  {
    name: 'the mark not sticky',
    file: 'apply.mjs',
    suite: AUTHORITY_SUITE,
    target: 'fields.outside_content = outsideNow || stillShaped;',
    mutant: 'fields.outside_content = outsideNow; // MUTANT: a clean save always clears the mark',
    defectCase: 'a ruling saved with untrusted content in context is marked on the rulings sheet, by code alone, until a clean save',
  },
];

// The entry modules plus every module they import by relative path, so the mutant copy runs
// exactly the code the live one does.
function moduleClosure() {
  return importClosure(HERE, [...ENTRY_MODULES, ...SUITE_HELPERS, ...SUITES]);
}

function copySkeleton(root, modules) {
  for (const f of new Set([...modules, ...SUITES])) cpSync(join(HERE, f), join(root, f));
  for (const rel of FIXTURES_RELS) {
    mkdirSync(join(root, rel), { recursive: true });
    cpSync(join(HERE, rel), join(root, rel), { recursive: true });
  }
}

function runSuite(dir, suite = SUITE) {
  return runNode(['--test', '--test-reporter=tap', join(dir, suite)]);
}

async function checkOneMutant(m, modules) {
  const original = readFileSync(join(HERE, m.file), 'utf8');
  const occurrences = original.split(m.target).length - 1;
  if (occurrences !== 1) {
    return { problem: `[${m.name}] target must appear exactly once in ${m.file} (found ${occurrences}). target: ${m.target}` };
  }
  const root = mkdtempSync(join(tmpdir(), 'nova-containment-mutant-'));
  try {
    copySkeleton(root, modules);
    const target = join(root, m.file);
    const mutated = original.replace(m.target, m.mutant);
    if (mutated === original) return { problem: `[${m.name}] the substitution did not change the bytes` };
    writeFileSync(target, mutated, 'utf8');
    if (readFileSync(target, 'utf8') === original) return { problem: `[${m.name}] the mutant on disk is byte-identical to the original` };

    const bad = await runSuite(root, m.suite || SUITE);
    const badFails = failingCases((bad.stdout || '') + (bad.stderr || ''));
    if (bad.status === 0) return { problem: `[${m.name}] the mutant PASSED the suite — the suite does not catch this defect` };
    if (!badFails.some((l) => l.includes(m.defectCase))) {
      return { problem: `[${m.name}] the mutant failed, but not on "${m.defectCase}" — an incidental failure proves nothing (${badFails.length} case(s) failed)` };
    }
    return { line: `  [${m.name}] PASS — mutant fails ${badFails.length} case(s) incl. "${m.defectCase}"` };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

async function main() {
  const modules = moduleClosure();
  const problems = [];
  const [results, ...good] = await Promise.all([
    pool(MUTANTS, mutantConcurrency(), (m) => checkOneMutant(m, modules)),
    ...SUITES.map((suite) => runSuite(HERE, suite)),
  ]);
  for (const r of results) {
    if (r.problem) problems.push(r.problem);
    else console.log(r.line);
  }
  good.forEach((g, i) => {
    if (g.status === 0) return;
    problems.push(`the REAL ${SUITES[i]} failed against the unmutated modules`);
    console.error((g.stdout || '') + (g.stderr || ''));
  });
  if (problems.length) {
    for (const p of problems) console.error(`mutation-check: FAIL — ${p}`);
    return 1;
  }
  console.log(`mutation-check: PASS — all ${MUTANTS.length} mutants caught by name; the real modules pass their own suites.`);
  return 0;
}

if (IS_ENTRYPOINT) exitWith('mutation-check', main);

export { main };
