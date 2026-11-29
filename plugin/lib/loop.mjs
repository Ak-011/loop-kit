// The outer loop: rounds until everything is done, waiting (not exiting) while only
// questions and blocked tasks are left, so an answer from the phone resumes work.
import { paths, updateTasks, writeJsonAtomic, readTasks } from './workspace.mjs';
import { recoverDoing, counts } from './tasks.mjs';
import { runRound } from './round.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function runLoop({ ws, cfg, deps, pollMs = 30_000, once = false, backoffMs = (cfg.backoffSec ?? 120) * 1000 }) {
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
      beat({ task: args.task.id, role: args.role });
      return deps.runAgent(args);
    },
  };

  const c = counts(readTasks(ws));
  await deps.notify({ kind: 'started', title: 'loop started', message: `${c.done}/${c.total} done, ${c.todo} to do` });

  let waitingNotified = false;
  let backoffs = 0;
  const finish = async (state, kind, title, message) => {
    beat({ state, task: null, role: null });
    await deps.notify({ kind, title, message });
    return { state: state === 'finished' ? 'done' : state, message };
  };

  try {
    for (;;) {
      beat({ state: 'running' });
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
        beat({ state: 'waiting', task: null, role: null });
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
