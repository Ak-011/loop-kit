import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { runLoop } from '../plugin/lib/loop.mjs';
import { answerTask, skipTask, retryTask, requestStop, statusText, initWorkspace } from '../plugin/lib/commands.mjs';
import { loadProject, readTasks, paths } from '../plugin/lib/workspace.mjs';
import { validateTasks } from '../plugin/lib/tasks.mjs';
import { runShell } from '../plugin/lib/exec.mjs';
import { workspace, task, tempDir } from './helpers.mjs';

function deps(behaviour = {}) {
  const notes = [];
  return {
    notes,
    d: {
      runShell,
      now: () => new Date().toISOString(),
      notify: async (n) => notes.push(n),
      runAgent: async ({ role, task: t, cwd, resultPath }) => {
        if (role === 'review') writeFileSync(resultPath, JSON.stringify({ verdict: 'pass' }));
        else if (behaviour[t.id] === 'question' && !t.answered) writeFileSync(resultPath, JSON.stringify({ outcome: 'question', question: `about ${t.id}?` }));
        else {
          writeFileSync(join(cwd, `${t.id}.txt`), 'ok\n');
          writeFileSync(resultPath, JSON.stringify({ outcome: 'done', summary: 'ok' }));
        }
        return { costUsd: 0.1 };
      },
    },
  };
}

test('runLoop runs every task, writes a heartbeat and reports finished', async () => {
  const { ws } = workspace([task('A'), task('B', { depends_on: ['A'] })]);
  const { d, notes } = deps();
  const end = await runLoop({ ws, cfg: loadProject(ws), deps: d, pollMs: 10 });
  assert.equal(end.state, 'done');
  assert.deepEqual(readTasks(ws).tasks.map((t) => t.status), ['done', 'done']);
  const hb = JSON.parse(readFileSync(paths(ws).heartbeat, 'utf8'));
  assert.equal(hb.state, 'finished');
  assert.equal(hb.pid, process.pid);
  assert.ok(notes.some((n) => n.kind === 'finished'));
  assert.ok(notes.some((n) => n.kind === 'started'));
});

test('runLoop waits for answers instead of exiting, then picks the answered task up', async () => {
  const { ws } = workspace([task('A')]);
  const { d, notes } = deps({ A: 'question' });
  const loop = runLoop({ ws, cfg: loadProject(ws), deps: d, pollMs: 20 });
  // wait until the loop parks A
  for (let i = 0; i < 100 && readTasks(ws).tasks[0].status !== 'needs-human'; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(readTasks(ws).tasks[0].status, 'needs-human');
  await answerTask(ws, 'A', 'yes, show it');
  const end = await loop;
  assert.equal(end.state, 'done');
  assert.match(readFileSync(paths(ws).answers, 'utf8'), /## A .*\nQ: about A\?\nA: yes, show it/);
  assert.equal(notes.filter((n) => n.kind === 'waiting').length, 1, 'one waiting notice, not one per poll');
});

test('requestStop ends a waiting loop cleanly', async () => {
  const { ws } = workspace([task('A')]);
  const { d, notes } = deps({ A: 'question' });
  const loop = runLoop({ ws, cfg: loadProject(ws), deps: d, pollMs: 20 });
  for (let i = 0; i < 100 && readTasks(ws).tasks[0].status !== 'needs-human'; i++) await new Promise((r) => setTimeout(r, 20));
  requestStop(ws);
  const end = await loop;
  assert.equal(end.state, 'stopped');
  assert.ok(notes.some((n) => n.kind === 'stopped'));
  assert.equal(JSON.parse(readFileSync(paths(ws).heartbeat, 'utf8')).state, 'stopped');
});

test('answerTask only answers a task that asked, and marks it answered', async () => {
  const { ws } = workspace([task('A'), task('B', { status: 'needs-human', question: 'q?' })]);
  await assert.rejects(answerTask(ws, 'A', 'x'), /A is todo, not waiting for an answer/);
  await answerTask(ws, 'B', 'go with option 2');
  const b = readTasks(ws).tasks[1];
  assert.equal(b.status, 'todo');
  assert.equal(b.answered, true);
});

test('skipTask and retryTask', async () => {
  const { ws } = workspace([task('A', { status: 'blocked', attempts: 3 }), task('B')]);
  await skipTask(ws, 'B', 'not needed');
  assert.equal(readTasks(ws).tasks[1].status, 'skipped');
  await retryTask(ws, 'A');
  const a = readTasks(ws).tasks[0];
  assert.equal(a.status, 'todo');
  assert.equal(a.attempts, 0);
  await assert.rejects(skipTask(ws, 'Z'), /no task Z/);
});

test('statusText lists questions first and shows counts and spend', async () => {
  const { ws } = workspace([task('A', { status: 'done' }), task('B', { status: 'needs-human', question: 'refund?' }), task('C', { status: 'blocked', blockedReason: 'verify failed' })]);
  const s = statusText(ws);
  assert.match(s, /1\/3 done/);
  assert.match(s, /WAITING ON YOU/);
  assert.ok(s.indexOf('B: refund?') < s.indexOf('C'), 'questions come first');
  assert.match(s, /C .*verify failed/);
});

test('initWorkspace writes a valid skeleton and refuses to overwrite', () => {
  const dir = tempDir('init-');
  initWorkspace(dir, { run: 'order-edit' });
  for (const f of ['loop.config.json', 'prd.md', 'tasks.json', 'progress.md', 'answers.md', '.gitignore']) assert.ok(existsSync(join(dir, f)), f);
  const cfg = JSON.parse(readFileSync(join(dir, 'loop.config.json'), 'utf8'));
  assert.equal(cfg.run, 'order-edit');
  assert.deepEqual(validateTasks(JSON.parse(readFileSync(join(dir, 'tasks.json'), 'utf8')), Object.keys(cfg.repos)), []);
  assert.throws(() => initWorkspace(dir, { run: 'order-edit' }), /already/);
});

test('the heartbeat round counter counts rounds, not waiting polls', async () => {
  const { ws } = workspace([task('A')]);
  const { d } = deps({ A: 'question' });
  const loop = runLoop({ ws, cfg: loadProject(ws), deps: d, pollMs: 10 });
  for (let i = 0; i < 100 && readTasks(ws).tasks[0].status !== 'needs-human'; i++) await new Promise((r) => setTimeout(r, 20));
  await new Promise((r) => setTimeout(r, 200)); // ~20 polls
  requestStop(ws);
  await loop;
  assert.equal(JSON.parse(readFileSync(paths(ws).heartbeat, 'utf8')).round, 1);
});

test('hold window: the loop announces the plan, waits, then starts by itself', async () => {
  const { ws } = workspace([task('A')]);
  const { d, notes } = deps();
  const started = Date.now();
  const end = await runLoop({ ws, cfg: loadProject(ws), deps: d, pollMs: 10, holdMs: 300 });
  assert.equal(end.state, 'done');
  assert.ok(Date.now() - started >= 300, 'waited for the hold');
  const kinds = notes.map((n) => n.kind);
  assert.ok(kinds.indexOf('plan-ready') < kinds.indexOf('started'), 'plan-ready comes before started');
  assert.match(notes.find((n) => n.kind === 'plan-ready').message, /1 task/);
});

test('hold window: approve starts at once, stop cancels', async () => {
  const { approve } = await import('../plugin/lib/commands.mjs');
  {
    const { ws } = workspace([task('A')]);
    const { d } = deps();
    const t0 = Date.now();
    const loop = runLoop({ ws, cfg: loadProject(ws), deps: d, pollMs: 10, holdMs: 60_000 });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(JSON.parse(readFileSync(paths(ws).heartbeat, 'utf8')).state, 'pending');
    approve(ws);
    assert.equal((await loop).state, 'done');
    assert.ok(Date.now() - t0 < 5000);
  }
  {
    const { ws } = workspace([task('A')]);
    const { d } = deps();
    const loop = runLoop({ ws, cfg: loadProject(ws), deps: d, pollMs: 10, holdMs: 60_000 });
    await new Promise((r) => setTimeout(r, 50));
    requestStop(ws);
    const end = await loop;
    assert.equal(end.state, 'stopped');
    assert.equal(readTasks(ws).tasks[0].status, 'todo', 'nothing ran');
  }
});

test('heartbeat reports the stage: implement, verify, review, commit', async () => {
  const { ws } = workspace([task('A')]);
  const { d } = deps();
  const seen = [];
  const peek = () => JSON.parse(readFileSync(paths(ws).heartbeat, 'utf8')).stage;
  const inner = d.runAgent;
  d.runAgent = async (args) => (seen.push(peek()), inner(args));
  d.runShell = async (cmd, opts) => (seen.push(peek()), runShell(cmd, opts));
  await runLoop({ ws, cfg: loadProject(ws), deps: d, pollMs: 10 });
  assert.deepEqual([...new Set(seen)], ['implement', 'verify', 'review', 'commit']);
  assert.equal(peek(), null, 'cleared when finished');
});

test('pause holds the loop between steps; resume carries on', async () => {
  const { pauseLoop, resumeLoop } = await import('../plugin/lib/commands.mjs');
  const { ws } = workspace([task('A'), task('B')]);
  const { d } = deps();
  pauseLoop(ws);
  const loop = runLoop({ ws, cfg: loadProject(ws), deps: d, pollMs: 10 });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(JSON.parse(readFileSync(paths(ws).heartbeat, 'utf8')).state, 'paused');
  assert.deepEqual(readTasks(ws).tasks.map((x) => x.status), ['todo', 'todo'], 'nothing ran while paused');
  resumeLoop(ws);
  assert.equal((await loop).state, 'done');
});

test('pauseTask and resumeTask', async () => {
  const { pauseTask, resumeTask } = await import('../plugin/lib/commands.mjs');
  const { ws } = workspace([task('A'), task('B', { status: 'done' })]);
  await pauseTask(ws, 'A');
  assert.equal(readTasks(ws).tasks[0].paused, true);
  await assert.rejects(pauseTask(ws, 'B'), /B is already done/);
  await resumeTask(ws, 'A');
  assert.equal(readTasks(ws).tasks[0].paused, undefined);
});

test('plan rate limits reported by an agent call land in .loop/usage.json', async () => {
  const { ws } = workspace([task('A')]);
  const { d } = deps();
  const inner = d.runAgent;
  d.runAgent = async (a) => ({ ...(await inner(a)), rateLimits: { fiveHour: { pct: 70, resetsAt: 'x' }, sevenDay: { pct: 9, resetsAt: 'y' } } });
  await runLoop({ ws, cfg: loadProject(ws), deps: d, pollMs: 10 });
  const u = JSON.parse(readFileSync(join(paths(ws).state, 'usage.json'), 'utf8'));
  assert.equal(u.fiveHour.pct, 70);
  assert.equal(u.source, 'agent');
  assert.ok(u.at);
});

test('prioritizeTask moves a task (and the deps it still needs) to the front of the queue', async () => {
  const { prioritizeTask } = await import('../plugin/lib/commands.mjs');
  const { ws } = workspace([task('A', { status: 'done' }), task('B'), task('C'), task('D', { depends_on: ['C'] }), task('E', { status: 'blocked', attempts: 3 })]);
  await prioritizeTask(ws, 'D');
  assert.deepEqual(readTasks(ws).tasks.map((t) => t.id), ['A', 'C', 'D', 'B', 'E']);
  await prioritizeTask(ws, 'E');
  const e = readTasks(ws).tasks.find((t) => t.id === 'E');
  assert.equal(e.status, 'todo');
  assert.equal(e.attempts, 0);
  assert.equal(readTasks(ws).tasks[1].id, 'E');
  await assert.rejects(prioritizeTask(ws, 'A'), /A is already done/);
});

test('moveTask puts a task right before another', async () => {
  const { moveTask } = await import('../plugin/lib/commands.mjs');
  const { ws } = workspace([task('A'), task('B'), task('C')]);
  await moveTask(ws, 'C', 'A');
  assert.deepEqual(readTasks(ws).tasks.map((t) => t.id), ['C', 'A', 'B']);
  await moveTask(ws, 'C', null);
  assert.deepEqual(readTasks(ws).tasks.map((t) => t.id), ['A', 'B', 'C']);
  await assert.rejects(moveTask(ws, 'Z', 'A'), /no task Z/);
});

test('preempting the running task stops its agent, gives the attempt back and the loop moves on', async () => {
  const { preemptTask } = await import('../plugin/lib/commands.mjs');
  const { ws } = workspace([task('A'), task('B')]);
  const { d } = deps();
  const inner = d.runAgent;
  d.runAgent = async (args) => {
    if (args.task.id === 'A' && args.role === 'implement') {
      return new Promise((resolve) => args.signal.addEventListener('abort', () => resolve({ costUsd: 0, error: 'preempted by you' })));
    }
    return inner(args);
  };
  const loop = runLoop({ ws, cfg: loadProject(ws), deps: d, pollMs: 10, preemptPollMs: 20 });
  for (let i = 0; i < 100 && readTasks(ws).tasks[0].status !== 'doing'; i++) await new Promise((r) => setTimeout(r, 20));
  await preemptTask(ws, 'A', { pause: true });
  // A is paused, so once B is done the loop waits; stop it there
  for (let i = 0; i < 200 && readTasks(ws).tasks[1].status !== 'done'; i++) await new Promise((r) => setTimeout(r, 20));
  requestStop(ws);
  await loop;
  const [a, b] = readTasks(ws).tasks;
  assert.equal(b.status, 'done', 'B ran after A was stopped');
  assert.equal(a.status, 'todo');
  assert.equal(a.paused, true);
  assert.equal(a.attempts, 0, 'stopping is not a failed attempt');
});

test('prioritizeTask resumes paused tasks in the chain and reports what still holds it up', async () => {
  const { prioritizeTask } = await import('../plugin/lib/commands.mjs');
  const { ws } = workspace([task('A', { status: 'blocked', attempts: 3 }), task('B', { paused: true }), task('C', { status: 'needs-human', question: 'q?' }), task('D', { depends_on: ['A', 'B', 'C'] })]);
  const r = await prioritizeTask(ws, 'D');
  assert.equal(readTasks(ws).tasks.find((t) => t.id === 'B').paused, undefined, 'paused dep resumed');
  assert.deepEqual(r.waitsFor, [{ id: 'A', why: 'blocked' }, { id: 'C', why: 'asking you' }]);
});
