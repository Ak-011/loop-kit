// The outer loop: rounds until everything is done, waiting (not exiting) while only
// questions and blocked tasks are left, so an answer from the phone resumes work.
import { existsSync, rmSync, readFileSync } from 'node:fs';
import { paths, updateTasks, writeJsonAtomic, readTasks, readText } from './workspace.mjs';
import { recoverDoing, counts } from './tasks.mjs';
import { runRound } from './round.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function runLoop({ ws, cfg, deps, pollMs = 30_000, once = false, backoffMs = (cfg.backoffSec ?? 120) * 1000, holdMs = 0, preemptPollMs = 1000 }) {
  const p = paths(ws);
  await updateTasks(ws, (d) => recoverDoing(d));

  const hb = { pid: process.pid, startedAt: deps.now(), state: 'running', task: null, role: null, round: 0 };
  const beat = (patch = {}) => {
    Object.assign(hb, patch, { beatAt: deps.now() });
    writeJsonAtomic(p.heartbeat, hb);
  };
  beat();
  const timer = setInterval(() => beat(), 20_000);
  timer.unref?.();

  const roundDeps = {
    ...deps,
    runAgent: async (args) => {
      beat({ task: args.task.id, role: args.role, stage: args.role });
      // the human can stop this agent from the monitor or the desk (.loop/PREEMPT holds the task id)
      const ac = new AbortController();
      const watch = setInterval(() => {
        try {
          if (readFileSync(p.preempt, 'utf8').trim() === args.task.id) {
            rmSync(p.preempt, { force: true });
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
    runShell: async (cmd, opts) => {
      beat({ stage: /^git commit\b/.test(cmd) ? 'commit' : 'verify' });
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
