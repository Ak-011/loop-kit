// The outer loop: rounds until everything is done, waiting (not exiting) while only
// questions and blocked tasks are left, so an answer from the phone resumes work.
import { existsSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { paths, updateTasks, writeJsonAtomic, readTasks, readText } from './workspace.mjs';
import { recoverDoing, counts, pickNext, exitState } from './tasks.mjs';
import { runRound, runInWorktree, prepareRepo } from './round.mjs';
import { makeLock, cleanupWorktrees } from './worktree.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function runLoop({ ws, cfg, deps, pollMs = 30_000, once = false, backoffMs = (cfg.backoffSec ?? 120) * 1000, holdMs = 0, preemptPollMs = 1000 }) {
  const p = paths(ws);
  await updateTasks(ws, (d) => recoverDoing(d));

  const parallel = !once && (cfg.maxParallel ?? 1) > 1;
  const hb = { pid: process.pid, startedAt: deps.now(), state: 'running', task: null, role: null, round: 0, workers: [], maxParallel: parallel ? cfg.maxParallel : 1 };
  // parallel mode: one entry per running task; task/role/stage mirror the first one for older readers
  const workers = new Map();
  const beat = (patch = {}) => {
    Object.assign(hb, patch, { beatAt: deps.now() });
    if (parallel) {
      hb.workers = [...workers].map(([task, w]) => ({ task, ...w }));
      const f = hb.workers[0];
      Object.assign(hb, { task: f?.task ?? null, role: f?.role ?? null, stage: f?.stage ?? null });
    }
    writeJsonAtomic(p.heartbeat, hb);
  };
  const setWorker = (id, patch) => { if (workers.has(id)) Object.assign(workers.get(id), patch); beat(); };
  beat();
  const timer = setInterval(() => beat(), 20_000);
  timer.unref?.();

  const roundDeps = {
    ...deps,
    runAgent: async (args) => {
      if (parallel) setWorker(args.task.id, { role: args.role, stage: args.role });
      else beat({ task: args.task.id, role: args.role, stage: args.role });
      // the human can stop this agent from the monitor or the desk (.loop/PREEMPT lists task ids, one per line)
      const ac = new AbortController();
      const watch = setInterval(() => {
        try {
          const ids = readFileSync(p.preempt, 'utf8').split('\n').map((x) => x.trim()).filter(Boolean);
          if (ids.includes(args.task.id)) {
            const rest = ids.filter((x) => x !== args.task.id);
            if (rest.length) writeFileSync(p.preempt, rest.join('\n') + '\n');
            else rmSync(p.preempt, { force: true });
            ac.abort();
          }
        } catch {}
      }, preemptPollMs);
      let r;
      try {
        r = await deps.runAgent({ ...args, signal: ac.signal });
      } finally {
        clearInterval(watch);
      }
      if (r?.rateLimits) writeJsonAtomic(p.usage, { ...r.rateLimits, at: deps.now(), source: 'agent' });
      return r;
    },
    // the monitor's pipeline shows which gate a task is in
    runShell: async (cmd, opts = {}) => {
      const stage = /^git commit\b/.test(cmd) ? 'commit' : 'verify';
      if (parallel) setWorker(opts.task, { stage });
      else beat({ stage });
      return deps.runShell(cmd, opts);
    },
  };

  const finishEarly = async (state, kind, title, message) => {
    beat({ state, task: null, role: null });
    clearInterval(timer);
    await deps.notify({ kind, title, message });
    return { state, message };
  };

  // Hold window: announce the plan to the phone; silence means yes.
  if (holdMs > 0) {
    rmSync(p.approve, { force: true });
    const holdUntil = new Date(Date.now() + holdMs).toISOString();
    beat({ state: 'pending', holdUntil });
    await deps.notify({ kind: 'plan-ready', title: 'plan ready', message: planSummary(ws, cfg, holdUntil) });
    while (Date.now() < Date.parse(holdUntil) && !existsSync(p.approve)) {
      if (existsSync(p.stop)) return finishEarly('stopped', 'stopped', 'plan cancelled', 'Stopped during the hold window; nothing ran.');
      await sleep(Math.min(pollMs, 1000));
    }
    rmSync(p.approve, { force: true });
    if (existsSync(p.stop)) return finishEarly('stopped', 'stopped', 'plan cancelled', 'Stopped during the hold window; nothing ran.');
    beat({ state: 'running', holdUntil: null });
  }

  const c = counts(readTasks(ws));
  await deps.notify({ kind: 'started', title: 'loop started', message: `${c.done}/${c.total} done, ${c.todo} to do` });

  let waitingNotified = false;
  let backoffs = 0;
  const finish = async (state, kind, title, message) => {
    beat({ state, task: null, role: null, stage: null });
    await deps.notify({ kind, title, message });
    return { state: state === 'finished' ? 'done' : state, message };
  };

  try {
    if (parallel) return await runParallel();
    for (;;) {
      if (existsSync(p.pause) && !existsSync(p.stop)) {
        beat({ state: 'paused', task: null, role: null, stage: null });
        await sleep(Math.min(pollMs, 1000));
        continue;
      }
      beat({ state: 'running', stage: 'pick' });
      const r = await runRound({ ws, cfg, deps: roundDeps });
      if (r.state !== 'backoff') backoffs = 0;
      if (r.state === 'backoff') {
        backoffs++;
        if (backoffs > (cfg.maxBackoffs ?? 10)) return finish('stopped', 'stopped', 'loop stopped: API keeps failing', r.message);
        beat({ state: 'running', task: null, role: null });
        await sleep(backoffMs * Math.min(backoffs, 5));
        continue;
      }
      if (r.state === 'continue') {
        hb.round++;
        waitingNotified = false;
        if (once) return finish('stopped', 'stopped', 'one round done', `${r.task}: ${r.outcome}`);
        continue;
      }
      if (r.state === 'waiting') {
        if (!waitingNotified) {
          const s = counts(readTasks(ws));
          await deps.notify({
            kind: 'waiting',
            title: 'loop is waiting on you',
            message: `${s['needs-human']} question(s), ${s.blocked} blocked, ${s.done}/${s.total} done. Answer from the desk; the loop resumes by itself.`,
          });
          waitingNotified = true;
        }
        beat({ state: 'waiting', task: null, role: null, stage: null });
        await sleep(pollMs);
        continue;
      }
      if (r.state === 'done') {
        const s = counts(readTasks(ws));
        return finish('finished', 'finished', 'all tasks done', `${s.done} done, ${s.skipped} skipped. Review the loop branches and push.`);
      }
      if (r.state === 'stopped') return finish('stopped', 'stopped', 'loop stopped', 'Stopped on request.');
      if (r.state === 'budget') return finish('stopped', 'stopped', 'budget used up', r.message);
      return finish('stopped', 'stopped', 'loop stopped on an error', r.message ?? r.state);
    }
  } finally {
    clearInterval(timer);
  }

  // Up to cfg.maxParallel tasks at once, each in its own worktree. A task only starts when
  // everything it depends on is done, so running tasks never wait on each other.
  async function runParallel() {
    const N = cfg.maxParallel, lock = makeLock(), running = new Map();
    let fatal = null, backoffUntil = 0;
    // the main checkouts sit on the loop branch; worktrees branch off it and commits land on it
    try {
      const open = readTasks(ws).tasks.filter((t) => !['done', 'skipped'].includes(t.status));
      const leftovers = readTasks(ws).leftovers ?? {};
      for (const name of new Set(open.map((t) => t.repo))) prepareRepo(cfg.repos[name].path, cfg.branchName, leftovers[name], null);
      await updateTasks(ws, (d) => { delete d.leftovers; });
      cleanupWorktrees(ws, cfg, readTasks(ws).tasks);
    } catch (e) {
      return finish('stopped', 'stopped', 'loop stopped on an error', e.message);
    }
    const onResult = (r) => {
      if (r.state === 'backoff') {
        backoffs++;
        backoffUntil = Date.now() + backoffMs * Math.min(backoffs, 5);
        if (backoffs > (cfg.maxBackoffs ?? 10)) fatal = { title: 'loop stopped: API keeps failing', message: r.message };
      } else if (r.state === 'continue') {
        backoffs = 0;
        hb.round++;
        waitingNotified = false;
      } else fatal = { title: 'loop stopped on an error', message: r.message ?? r.state };
    };
    const start = (id) => {
      workers.set(id, { role: null, stage: 'pick', since: deps.now() });
      beat({ state: 'running' });
      const run = runInWorktree({ ws, cfg, deps: roundDeps, id, lock })
        .catch((e) => ({ state: 'error', message: e.message, task: id }))
        .then((r) => {
          running.delete(id);
          workers.delete(id);
          onResult(r);
          beat();
        });
      running.set(id, run);
    };
    const budgetHit = () => {
      const d = readTasks(ws);
      if ((d.spentUsd ?? 0) >= cfg.budget.perRunUsd) return `run budget $${cfg.budget.perRunUsd} used up ($${Math.round((d.spentUsd ?? 0) * 100) / 100})`;
      if (cfg.budget.tokens && (d.tokens?.total ?? 0) >= cfg.budget.tokens) return `token budget ${cfg.budget.tokens} used up (${d.tokens.total})`;
      return null;
    };
    for (;;) {
      const stop = existsSync(p.stop), paused = existsSync(p.pause) && !stop, over = budgetHit();
      if (!stop && !paused && !over && !fatal && Date.now() >= backoffUntil) {
        while (running.size < N) {
          const next = pickNext(readTasks(ws), new Set(running.keys()));
          if (!next) break;
          start(next.id);
        }
      }
      if (running.size) {
        await Promise.race([...running.values(), sleep(1000)]);
        continue;
      }
      cleanupWorktrees(ws, cfg, readTasks(ws).tasks);
      if (fatal) return finish('stopped', 'stopped', fatal.title, fatal.message);
      if (stop) return finish('stopped', 'stopped', 'loop stopped', 'Stopped on request.');
      if (over) return finish('stopped', 'stopped', 'budget used up', over);
      if (paused) {
        beat({ state: 'paused' });
        await sleep(Math.min(pollMs, 1000));
        continue;
      }
      if (Date.now() < backoffUntil) {
        beat({ state: 'running' });
        await sleep(Math.min(1000, backoffUntil - Date.now()));
        continue;
      }
      const ex = exitState(readTasks(ws));
      if (ex === 'done') {
        const s = counts(readTasks(ws));
        return finish('finished', 'finished', 'all tasks done', `${s.done} done, ${s.skipped} skipped. Review the loop branches and push.`);
      }
      if (ex === 'runnable') continue;
      if (!waitingNotified) {
        const s = counts(readTasks(ws));
        await deps.notify({ kind: 'waiting', title: 'loop is waiting on you', message: `${s['needs-human']} question(s), ${s.blocked} blocked, ${s.done}/${s.total} done. Answer from the desk; the loop resumes by itself.` });
        waitingNotified = true;
      }
      beat({ state: 'waiting' });
      // wake early when an answer, a retry or a stop arrives
      for (let w = 0; w < pollMs; w += Math.min(1000, pollMs)) {
        await sleep(Math.min(1000, pollMs));
        if (existsSync(p.stop) || pickNext(readTasks(ws))) break;
      }
    }
  }
}

function planSummary(ws, cfg, holdUntil) {
  const doc = readTasks(ws);
  const todo = doc.tasks.filter((t) => t.status === 'todo');
  const repos = [...new Set(todo.map((t) => t.repo))].join(', ');
  const at = new Date(holdUntil).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false });
  const prd = readText(paths(ws).prd);
  const m = prd.match(/## Decisions[^\n]*\n([\s\S]*?)(?=\n## |$)/);
  const decisions = m ? m[1].split('\n').filter((l) => /^\s*[-*]/.test(l)).map((l) => l.replace(/^\s*[-*]\s*/, '')) : [];
  const lines = [`${todo.length} task(s) in ${repos || '-'}. Starts ${at} unless you stop or change it from the desk.`];
  if (decisions.length) lines.push(`${decisions.length} decision(s) made for you:`, ...decisions.slice(0, 3).map((d) => `- ${d.slice(0, 120)}`));
  if (decisions.length > 3) lines.push(`(+${decisions.length - 3} more in prd.md)`);
  return lines.join('\n');
}
