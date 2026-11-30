import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, existsSync, mkdirSync, lstatSync } from 'node:fs';
import { join } from 'node:path';
import { runLoop } from '../plugin/lib/loop.mjs';
import { runNow, requestStop } from '../plugin/lib/commands.mjs';
import { loadProject, readTasks, paths } from '../plugin/lib/workspace.mjs';
import { pickNext } from '../plugin/lib/tasks.mjs';
import { runShell } from '../plugin/lib/exec.mjs';
import { workspace, task } from './helpers.mjs';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, tries = 300) {
  for (let i = 0; i < tries && !fn(); i++) await wait(20);
}

// Fake agents that record how many implementers run at the same time.
function deps({ hold = 60, write = (t) => ({ [`${t.id}.txt`]: 'ok\n' }) } = {}) {
  const seen = { live: 0, max: 0, cwds: {}, hb: [] };
  return {
    seen,
    d: {
      runShell,
      now: () => new Date().toISOString(),
      notify: async () => {},
      runAgent: async ({ role, task: t, cwd, resultPath }) => {
        if (role === 'review') {
          writeFileSync(resultPath, JSON.stringify({ verdict: 'pass' }));
          return { costUsd: 0.1 };
        }
        seen.live++;
        seen.max = Math.max(seen.max, seen.live);
        seen.cwds[t.id] = cwd;
        await wait(hold);
        for (const [f, body] of Object.entries(write(t))) writeFileSync(join(cwd, f), body);
        writeFileSync(resultPath, JSON.stringify({ outcome: 'done', summary: 'ok' }));
        seen.live--;
        return { costUsd: 0.1 };
      },
    },
  };
}
const git = (repo, ...a) => repo.git(...a);

test('independent tasks run at the same time, each in its own worktree, and land on the loop branch', async () => {
  const { ws, repo } = workspace([task('A'), task('B'), task('C', { depends_on: ['A', 'B'] })]);
  const { d, seen } = deps();
  const end = await runLoop({ ws, cfg: loadProject(ws), deps: d, pollMs: 10 });
  assert.equal(end.state, 'done');
  assert.equal(seen.max, 2, 'A and B ran together');
  assert.ok(seen.cwds.A.includes(join('.loop', 'worktrees', 'app', 'A')), 'A worked in its worktree');
  assert.notEqual(seen.cwds.A, repo.dir, 'never in the person checkout');
  assert.equal(git(repo, 'rev-parse', '--abbrev-ref', 'HEAD'), 'loop/demo');
  for (const f of ['A.txt', 'B.txt', 'C.txt']) assert.ok(existsSync(join(repo.dir, f)), `${f} is on the loop branch`);
  assert.equal(git(repo, 'log', '--format=%s', 'main..loop/demo').split('\n').length, 3, 'one commit per task');
  assert.equal(git(repo, 'worktree', 'list').split('\n').length, 1, 'worktrees are cleaned up');
  const t = readTasks(ws).tasks;
  assert.ok(t.every((x) => x.status === 'done' && x.commit), 'every task has its loop-branch commit');
});

test('a task waits while something it depends on is still running', async () => {
  const { ws } = workspace([task('A'), task('B', { depends_on: ['A'] })]);
  const { d, seen } = deps();
  await runLoop({ ws, cfg: loadProject(ws), deps: d, pollMs: 10 });
  assert.equal(seen.max, 1, 'B never started next to A');
});

test('pickNext skips tasks already taken by another worker', () => {
  const doc = { tasks: [task('A'), task('B')] };
  assert.equal(pickNext(doc, new Set(['A'])).id, 'B');
  assert.equal(pickNext(doc, new Set(['A', 'B'])), null);
});

test('two tasks that edit the same line: the second one runs again on the latest code without using up a try', async () => {
  const { ws, repo } = workspace([task('A', { verify: 'true' }), task('B', { verify: 'true' })]);
  // both write shared.txt; whoever lands second conflicts once, then redoes it on top of the first
  const { d } = deps({ write: (t) => ({ 'shared.txt': `${t.id} was here\n`, [`${t.id}.txt`]: 'ok\n' }) });
  const end = await runLoop({ ws, cfg: loadProject(ws), deps: d, pollMs: 10 });
  assert.equal(end.state, 'done');
  const t = readTasks(ws).tasks;
  const second = t.find((x) => x.conflicts);
  assert.ok(second, 'one task hit the conflict');
  assert.match(second.notes, /\[retry on latest\]/);
  assert.equal(second.attempts, 1, 'the conflict did not use up a try');
  assert.ok(existsSync(join(repo.dir, 'A.txt')) && existsSync(join(repo.dir, 'B.txt')));
});

test('the main checkout dependencies are linked into each worktree and never committed', async () => {
  const { ws, repo } = workspace([task('A', { verify: 'test -f node_modules/dep.js && test -f A.txt' })]);
  writeFileSync(join(repo.dir, '.gitignore'), 'node_modules/\n');
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'ignore deps');
  mkdirSync(join(repo.dir, 'node_modules'));
  writeFileSync(join(repo.dir, 'node_modules', 'dep.js'), '1\n');
  const { d, seen } = deps();
  const end = await runLoop({ ws, cfg: loadProject(ws), deps: d, pollMs: 10 });
  assert.equal(end.state, 'done', readTasks(ws).tasks[0].notes);
  assert.ok(seen.cwds.A, 'ran in a worktree');
  assert.equal(git(repo, 'show', '--name-only', '--format=', 'HEAD'), 'A.txt', 'only the task file was committed');
});

test('run now with replace stops the running task, which keeps its work and runs again later', async () => {
  const { ws } = workspace([task('A'), task('B'), task('C')], { maxParallel: 2 });
  const { d: base } = deps({ hold: 30 });
  const d = { ...base };
  let blockA = true;
  d.runAgent = async (args) => {
    if (args.task.id === 'A' && args.role === 'implement' && blockA) {
      return new Promise((resolve) => args.signal.addEventListener('abort', () => resolve({ costUsd: 0, error: 'preempted by you' })));
    }
    if (args.task.id === 'B' && args.role === 'implement') await wait(400);
    return base.runAgent(args);
  };
  const loop = runLoop({ ws, cfg: loadProject(ws), deps: d, pollMs: 10, preemptPollMs: 20 });
  await until(() => readTasks(ws).tasks.filter((t) => t.status === 'doing').length === 2);
  blockA = false;
  await runNow(ws, 'C', { replace: 'A' });
  await until(() => readTasks(ws).tasks.find((t) => t.id === 'C').status === 'done');
  const hbWorkers = JSON.parse(readFileSync(paths(ws).heartbeat, 'utf8')).workers;
  assert.ok(Array.isArray(hbWorkers), 'heartbeat lists workers');
  await until(() => readTasks(ws).tasks.every((t) => t.status === 'done'));
  requestStop(ws);
  await loop;
  const a = readTasks(ws).tasks.find((t) => t.id === 'A');
  assert.equal(a.status, 'done', 'A ran again after being replaced');
  assert.match(a.notes, /\[stopped by you\]/);
});

test('maxParallel 1 keeps working in the checkout itself, one task at a time', async () => {
  const { ws, repo } = workspace([task('A'), task('B')], { maxParallel: 1 });
  const { d, seen } = deps();
  await runLoop({ ws, cfg: loadProject(ws), deps: d, pollMs: 10 });
  assert.equal(seen.max, 1);
  assert.equal(seen.cwds.A, repo.dir);
  assert.ok(!existsSync(join(ws, '.loop', 'worktrees')));
});

test('the heartbeat lists every running task with its stage', async () => {
  const { ws } = workspace([task('A'), task('B')]);
  const { d } = deps({ hold: 200 });
  const loop = runLoop({ ws, cfg: loadProject(ws), deps: d, pollMs: 10 });
  await until(() => { try { const w = JSON.parse(readFileSync(paths(ws).heartbeat, 'utf8')).workers; return w.length === 2 && w.every((x) => x.stage === 'implement'); } catch { return false; } });
  const hb = JSON.parse(readFileSync(paths(ws).heartbeat, 'utf8'));
  assert.deepEqual(hb.workers.map((w) => w.task).sort(), ['A', 'B']);
  assert.ok(hb.workers.every((w) => w.stage === 'implement'));
  assert.equal(hb.maxParallel, 2);
  await loop;
  assert.ok(lstatSync(paths(ws).heartbeat).isFile());
});

test('a commit that could not land is not lost: the next try carries it and both land together', async () => {
  const { rmSync } = await import('node:fs');
  const { ws, repo } = workspace([task('A', { verify: 'true' }), task('B')]);
  let tries = 0;
  const { d: base } = deps({ hold: 10 });
  const d = { ...base, runAgent: async (args) => {
    if (args.role === 'implement' && args.task.id === 'A') {
      tries++;
      if (tries === 1) writeFileSync(join(repo.dir, 'stray.txt'), 'someone edited the checkout\n'); // integration refuses
      else rmSync(join(repo.dir, 'stray.txt'), { force: true });
      writeFileSync(join(args.cwd, `A${tries}.txt`), 'ok\n');
    }
    return base.runAgent(args);
  } };
  const end = await runLoop({ ws, cfg: loadProject(ws), deps: d, pollMs: 10 });
  assert.equal(end.state, 'done', readTasks(ws).tasks[0].notes);
  assert.ok(existsSync(join(repo.dir, 'A1.txt')), 'the first try\'s commit landed');
  assert.ok(existsSync(join(repo.dir, 'A2.txt')), 'the second try\'s work landed');
  assert.match(readTasks(ws).tasks[0].notes, /uncommitted changes/);
});

test('worktrees of skipped tasks are cleaned up', async () => {
  const { cleanupWorktrees, ensureWorktree, wtPath } = await import('../plugin/lib/worktree.mjs');
  const { ws } = workspace([task('A'), task('B', { status: 'skipped' })]);
  const cfg = loadProject(ws);
  const { prepareRepo } = await import('../plugin/lib/round.mjs');
  prepareRepo(cfg.repos.app.path, cfg.branchName, null, null);
  await ensureWorktree({ ws, cfg, repoName: 'app', id: 'B', runShell });
  assert.ok(existsSync(wtPath(ws, 'app', 'B')));
  cleanupWorktrees(ws, cfg, readTasks(ws).tasks);
  assert.ok(!existsSync(wtPath(ws, 'app', 'B')));
});
