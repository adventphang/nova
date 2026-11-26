// scheduler.mjs: the host's clock, one tick at a time: reads the three schedule files again, settles the runs that have
// ended, decides which slots are due (schedule.mjs), and wakes the session (wake.mjs).
//
// The host is only a clock: it holds what keeps Nova alive and on time, never what she does for the owner. It runs no
// check of its own and reads no source: a due slot wakes the session with the job's own prompt, and Nova does the work.
// Every enabled job in the manifest is the host's. A one-shot's moment wakes the session with its prompt, once.
//
// A wake is delivered to the session's inbox socket when the inbox record is its own, else typed into the pane
// (wake.mjs). An inbox wake to an idle session that has not moved its stamp within wakeConfirmSec is typed as well. A
// wake that cannot be delivered either way leaves the slot undecided, so the next tick tries again for as long as the
// job's catch-up rule allows. In a dry run (host.mjs --dry) a due wake is decided and logged as delivered `via: dry`,
// and nothing reaches the session.
//
// What it publishes: state/host/schedule.json, every tick: whether the host is holding the schedule, each job with its
// next slot, last fire and whether its run is going, each one-shot, and whether each file read cleanly. For the boot
// routine and `host.mjs --schedule`.
//
// Export: scheduleTick(state, obs, io); sources (for --schedule).
// io: { now, cfg, dry, paths: { crons, oneshots, config, inbox, busyDir, stateDir }, log(event, extra), digest(line),
//       readText(path) -> text | null, writeText(path, text), capture(), keys(args), panePid(), stillUp(pid) }.
//
// Node built-ins only, and Nova's ops modules. British English in prose and logs; American English in identifiers.

import { join } from 'node:path';
import { readManifest, readOneshots, readJobConfig, hashOf, planJob, planOneshot, runEnded, wakeText, digestLine, RUN_MAX } from './schedule.mjs';
import { readInbox, sendInbox, typeLine } from './wake.mjs';
import { descends } from './restart.mjs';
import { readMarkers } from './busy.mjs';
import { nextSlot } from './cron.mjs';

const MIN = 60 * 1000;
// A file that cannot be read for a tick is most often a checkout or a save in flight: told once it lasts this long.
const UNREADABLE_TELL_TICKS = 2;

// The three schedule files, each with the last version that read cleanly: from this process's memory, else from the copy
// the host keeps in its state folder. Returns { manifest, oneshots, config } as parsed, each possibly null, with
// status (ok or rejected) and problems (codes) for each. quiet: nothing logged, told or kept (for --schedule).
const memory = { manifest: null, oneshots: null, config: null };
const FILES = { manifest: 'crons.json', oneshots: 'ops/clock/oneshots.json', config: 'ops/clock/config.json' };
export function sources(S, io, { quiet = false } = {}) {
  const { now, cfg } = io;
  const sc = cfg.schedule;
  const parsers = {
    // No path is a world with no manifest (a test's); a path that cannot be read is a rejected edit.
    manifest: (t, path) => (path === null ? { ok: true, jobs: [], problems: [] } : readManifest(t, sc)),
    oneshots: (t) => readOneshots(t, sc),
    config: (t) => readJobConfig(t),
  };
  const out = { status: {}, problems: {} };
  for (const kind of ['manifest', 'oneshots', 'config']) {
    out.status[kind] = 'ok';
    out.problems[kind] = [];
    const path = io.paths[kind === 'manifest' ? 'crons' : kind] || null;
    const text = path ? io.readText(path) : null;
    const hash = text === null ? 'none' : hashOf(text);
    const good = join(io.paths.stateDir, `${kind}-good.json`);
    let m = memory[kind];
    if (!m || m.hash !== hash) {
      const r = parsers[kind](text, path);
      if (r.ok) {
        m = { hash, parsed: r, at: now };
        memory[kind] = m;
      } else {
        // Ticks in a row it could not be read: a checkout or a save in flight is one tick, told only if it lasts.
        let passing = false;
        if (!quiet) {
          S.unreadable[kind] = text === null ? Math.min((S.unreadable[kind] || 0) + 1, 1000) : 0;
          passing = text === null && S.unreadable[kind] < UNREADABLE_TELL_TICKS;
          if (passing) io.log(`${kind}-unreadable`, { ticks: S.unreadable[kind] });
        }
        if (!m) {
          // The first look in this process: the last clean version is the copy on disk.
          const kept = io.readText(good);
          let g = null;
          try { g = kept && JSON.parse(kept); } catch { /* no copy */ }
          const gp = g && typeof g.text === 'string' ? parsers[kind](g.text, good) : null;
          if (gp && gp.ok) { m = { hash: hashOf(g.text), parsed: gp, at: Number(g.at) || null }; memory[kind] = m; }
        }
        if (!quiet && !passing && S.rejected[kind] !== hash) {
          S.rejected[kind] = hash;
          io.log(`${kind}-rejected`, { problems: r.problems.slice(0, 20).map((p) => `${p.name || (p.index ?? 'file')}:${p.code}`) });
          io.digest(digestLine('rejected', { file: FILES[kind], problems: r.problems, since: m ? m.at : null }));
        }
        out[kind] = m ? m.parsed : null;
        out.status[kind] = 'rejected';
        out.problems[kind] = r.problems.slice(0, 20).map((p) => `${p.name || (p.index ?? 'file')}:${p.code}`);
        continue;
      }
    }
    out[kind] = m.parsed;
    if (!quiet) {
      // Taken in: logged, and kept on disk as the last clean version, once per version.
      if (S.loaded[kind] !== hash) {
        S.loaded[kind] = hash;
        if (text !== null) io.writeText(good, JSON.stringify({ at: now, text }));
        const p = m.parsed;
        io.log(`${kind}-loaded`, kind === 'manifest' ? { jobs: p.jobs.length } : kind === 'oneshots' ? { items: p.items.length } : {});
      }
      S.rejected[kind] = null;
      S.unreadable[kind] = 0;
    }
    // A clean config can still carry keys the host does not read, or values out of bounds: told once per set.
    if (kind === 'config' && !quiet && (m.parsed.ignored.length || m.parsed.problems.length)) {
      const key = hashOf(JSON.stringify([m.parsed.ignored, m.parsed.problems]));
      if (S.ignored !== key) {
        S.ignored = key;
        io.log('config-defaults', { ignored: m.parsed.ignored.slice(0, 20), problems: m.parsed.problems.slice(0, 20).map((p) => `${p.name}.${p.key}`) });
        io.digest(digestLine('config-defaults', { problems: [...m.parsed.problems, ...m.parsed.ignored.map((k) => ({ name: k, index: null, code: 'ignored' }))] }));
      }
    }
  }
  return out;
}

function markerLive(io, name) {
  try { return readMarkers(io.paths.busyDir, io.now, (pid) => io.stillUp(pid)).some((m) => m.live && m.name === name); } catch { return false; }
}

// Inbox first, then the pane. Resolves { delivered, via } or { delivered: false, why }. A dry run delivers nothing.
async function deliver(w, obs, io) {
  if (io.dry) return { delivered: true, via: 'dry' };
  const inbox = readInbox(io.paths.inbox, obs.entry, io.now);
  if (inbox.ok) {
    const r = await sendInbox({ pipe: inbox.pipe, token: inbox.token, text: w.inbox, settleMs: io.cfg.schedule.inboxSettleMs });
    if (r.ok) return { delivered: true, via: 'inbox' };
    io.log('wake-inbox-failed', { why: r.why });
  } else io.log('wake-inbox-unusable', { why: inbox.why });
  const pane = io.panePid();
  if (!obs.table || !pane || !descends(obs.table, obs.entry.pid, pane)) return { delivered: false, why: 'not-in-pane' };
  const t = await typeLine({ capture: io.capture, keys: io.keys }, w.typed);
  return t.ok ? { delivered: true, via: 'keys' } : { delivered: false, why: t.why };
}

function runMs(name, conf, sc) {
  const j = conf && conf.jobs[name];
  return Math.min(RUN_MAX.max, (j && j.runMaxMinutes) || sc.runMaxMinutes) * MIN;
}

// A wake that reached the inbox while the session was idle waits for its stamp to move; past wakeConfirmSec it is typed too.
async function settleConfirms(S, obs, io) {
  const keep = [];
  for (const c of S.confirms) {
    const st = obs.stamp;
    const moved = st && ((Number.isFinite(st.lastProgressAt) && st.lastProgressAt > c.wakeAt) || (st.state === 'busy' && st.since > c.wakeAt));
    if (moved) { io.log('wake-confirmed', { kind: c.kind, name: c.name }); continue; }
    if (io.now < c.by) { keep.push(c); continue; }
    const w = wakeText({ kind: c.kind, name: c.name, prompt: '', slot: c.slot, catchUp: c.catchUp });
    const pane = io.panePid();
    let r = { ok: false, why: 'not-in-pane' };
    if (obs.table && pane && descends(obs.table, obs.entry.pid, pane)) r = await typeLine({ capture: io.capture, keys: io.keys }, w.typed);
    io.log(r.ok ? 'wake-fallback-typed' : 'wake-unconfirmed', { kind: c.kind, name: c.name, ...(r.ok ? {} : { why: r.why }) });
  }
  S.confirms = keep;
}

async function fireOne(f, S, obs, io, src) {
  const { now, cfg } = io;
  const sc = cfg.schedule;
  const name = f.kind === 'oneshot' ? f.item.name : f.job.name;
  const prompt = f.kind === 'oneshot' ? f.item.prompt : f.job.prompt;
  const w = wakeText({ kind: f.kind, name, prompt, slot: f.slot, catchUp: f.catchUp });
  const d = await deliver(w, obs, io);
  if (!d.delivered) {
    io.log('wake-failed', { kind: f.kind, name, slot: f.slot, why: d.why });
    // Undecided: the next tick sees this slot again, and its catch-up rule says whether it still fires.
    if (f.kind === 'oneshot') return;
    const st = S.jobs[name];
    st.seenThrough = f.slot - 1;
    st.retrySlot = f.slot;
    return;
  }
  if (f.kind === 'oneshot') {
    S.oneshots[f.key] = { decidedAt: now, outcome: 'fired' };
    io.log('oneshot-fired', { key: f.key, name, catchUp: f.catchUp, via: d.via });
  } else {
    const st = S.jobs[name];
    st.lastFiredAt = now;
    st.lastSlot = f.slot;
    st.retrySlot = null;
    if (!f.job.recurring) st.firedOnce = true;
    st.run = { wakeAt: now, until: now + runMs(name, src.config, sc), pid: obs.entry.pid };
    io.log('slot-fired', { job: name, slot: f.slot, catchUp: f.catchUp, via: d.via, ...(f.job.recurring ? {} : { once: true }) });
  }
  if (d.via === 'inbox' && obs.stamp && obs.stamp.state === 'idle') {
    S.confirms.push({ kind: f.kind, name, wakeAt: now, by: now + sc.wakeConfirmSec * 1000, slot: f.slot, catchUp: f.catchUp });
  }
}

function publish(S, src, jobs, held, io) {
  const { now, cfg } = io;
  const sc = cfg.schedule;
  const doc = {
    v: 1,
    at: now,
    enabled: sc.enabled,
    ...(io.dry ? { dry: true } : {}),
    held,
    files: { ...src.status },
    jobs: jobs.map((j) => {
      const st = S.jobs[j.name] || {};
      return { name: j.name, catchUp: j.catchUp.rule,
        next: nextSlot(j.cronObj, now), lastFiredAt: st.lastFiredAt ?? null, running: !!st.run };
    }),
    oneshots: (src.oneshots ? src.oneshots.items : []).map((o) => {
      const d = S.oneshots[`${o.name}@${o.at}`];
      return { name: o.name, at: o.at, state: d ? d.outcome : 'waiting' };
    }),
  };
  io.writeText(join(io.paths.stateDir, 'schedule.json'), `${JSON.stringify(doc)}\n`);
}

// One tick of the clock, after the watchdog's and the restart handler's. obs is the watchdog's observation.
export async function scheduleTick(state, obs, io) {
  const { now, cfg } = io;
  const sc = cfg.schedule;
  const S = state.schedule;
  if (!sc.enabled) return;
  const src = sources(S, io);
  const jobs = src.manifest ? src.manifest.jobs : [];
  const names = new Set(jobs.map((j) => j.name));
  // A job removed from the manifest (or disabled) is forgotten; added back, it starts from its next slot. With no
  // clean manifest at all (an unreadable crons.json and no copy kept) nothing is forgotten.
  if (src.manifest) for (const name of Object.keys(S.jobs)) if (!names.has(name)) delete S.jobs[name];

  for (const j of jobs) {
    const st = S.jobs[j.name];
    if (!st || !st.run) continue;
    const why = runEnded(st.run, obs, now, markerLive(io, `job-${j.name}`));
    if (why) { io.log('run-ended', { job: j.name, why }); st.run = null; }
  }

  // The host wakes the session only while it is up and nothing else has it: slots wait while it is down, stuck or
  // being restarted, and the catch-up rules judge them when it is back.
  const able = state.nova.status === 'up' && !!obs.entry && !state.nova.outage && !state.restart.phase;
  if (!able) { publish(S, src, jobs, true, io); return; }
  await settleConfirms(S, obs, io);

  const grace = { graceMs: sc.onTimeGraceMinutes * MIN, maxDays: sc.maxCatchUpDays };
  const fires = [];
  const missed = [];
  for (const j of jobs) {
    const prev = S.jobs[j.name];
    const p = planJob(prev, j, now, { ...grace, running: !!(prev && prev.run) });
    const retrying = prev && prev.retrySlot;
    S.jobs[j.name] = { ...p.st, retrySlot: prev ? prev.retrySlot ?? null : null };
    if (p.isNew) io.log('job-new', { job: j.name });
    if (p.skippedRunning) io.log('slots-skipped-running', { job: j.name, count: p.skippedRunning, through: now });
    // A slot tried again after a failed wake is not a new miss; one that runs out of tries is.
    if (p.missed && !(retrying && p.fire && p.fire.slot === retrying && p.missed.count === 1)) {
      missed.push({ name: j.name, count: p.missed.count, caughtUp: p.missed.caughtUp });
      io.log('slots-missed', { job: j.name, count: p.missed.count, caughtUp: p.missed.caughtUp, through: now });
    }
    if (!p.fire && retrying) S.jobs[j.name].retrySlot = null;
    if (p.fire) fires.push({ kind: 'job', job: j, slot: p.fire.slot, catchUp: p.fire.catchUp });
  }
  for (const o of src.oneshots ? src.oneshots.items : []) {
    const p = planOneshot(o, S.oneshots, now, grace);
    if (p.act === 'fire') fires.push({ kind: 'oneshot', item: o, key: p.key, slot: o.at, catchUp: p.catchUp });
    if (p.act === 'missed') {
      S.oneshots[p.key] = { decidedAt: now, outcome: 'missed' };
      io.log('oneshot-missed', { key: p.key, name: o.name });
      missed.push({ name: o.name, count: 1, caughtUp: false });
    }
  }
  if (missed.length) io.digest(digestLine('missed', { missed }));
  fires.sort((a, b) => a.slot - b.slot);
  for (const f of fires) {
    try { await fireOne(f, S, obs, io, src); } catch (e) { io.log('fire-failed', { name: f.kind === 'oneshot' ? f.item.name : f.job.name, error: String((e && e.message) || e).slice(0, 120) }); }
  }
  publish(S, src, jobs, false, io);
}
