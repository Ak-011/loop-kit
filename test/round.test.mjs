import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { runRound } from '../plugin/lib/round.mjs';
import { loadProject, readTasks, paths } from '../plugin/lib/workspace.mjs';
import { runShell } from '../plugin/lib/exec.mjs';
import { workspace, task } from './helpers.mjs';

// Fake agents: the implementer writes <id>.txt (or not), the reviewer passes or fails.
function fakeDeps({ implement = 'write', review = 'pass', cost = 0.5 } = {}) {
  const calls = { implement: 0, review: 0, notify: [] };
  return {
    calls,
    deps: {
      runShell,
      notify: async (n) => calls.notify.push(n),
      now: () => '2026-11-29T00:00:00Z',
      runAgent: async ({ role, task: t, cwd, resultPath }) => {
        calls[role]++;
        if (role === 'implement') {
          const mode = typeof implement === 'function' ? implement(calls.implement) : implement;
          if (mode === 'write') {
            writeFileSync(join(cwd, `${t.id}.txt`), 'ok\n');
            writeFileSync(resultPath, JSON.stringify({ outcome: 'done', summary: 'wrote file', learnings: `learned from ${t.id}` }));
          } else if (mode === 'half') {
            writeFileSync(join(cwd, 'scratch.txt'), `half work ${calls.implement}\n`);
            writeFileSync(resultPath, JSON.stringify({ outcome: 'done', summary: 'claims done' }));
          } else if (mode === 'nothing') {
            writeFileSync(resultPath, JSON.stringify({ outcome: 'done', summary: 'claims done' }));
          } else if (mode === 'question') {
            writeFileSync(resultPath, JSON.stringify({ outcome: 'question', question: 'Show refund line?' }));
          } else if (mode === 'no-result') {
            // agent crashed without writing a result
          }
        } else {
          const verdict = typeof review === 'function' ? review(calls.review) : review;
          writeFileSync(resultPath, JSON.stringify({ verdict, reasons: verdict === 'pass' ? [] : ['missing error code'] }));
        }
        return { costUsd: cost };
      },
    },
  };
}

async function round(ws, deps) {
  return runRound({ ws, cfg: loadProject(ws), deps });
}

test('happy path: task done, committed on the loop branch, learnings saved, cost counted', async () => {
  const { ws, repo } = workspace([task('A')]);
  const { deps, calls } = fakeDeps();
  const r = await round(ws, deps);
  assert.equal(r.state, 'continue');
  const doc = readTasks(ws);
  assert.equal(doc.tasks[0].status, 'done');
  assert.equal(doc.tasks[0].attempts, 1);
  assert.equal(doc.spentUsd, 1); // implement + review
  assert.equal(repo.git('rev-parse', '--abbrev-ref', 'HEAD'), 'loop/demo');
  assert.match(repo.git('log', '-1', '--pretty=%s'), /^\[Feature\]: A make A$/);
  assert.equal(repo.git('status', '--porcelain'), '');
  assert.match(readFileSync(paths(ws).progress, 'utf8'), /learned from A/);
  assert.equal(calls.review, 1);
  const next = await round(ws, deps);
  assert.equal(next.state, 'done');
});

test('verify failure retries with notes, then blocks after maxAttempts and stashes the leftovers', async () => {
  const { ws, repo } = workspace([task('A')], { maxAttempts: 2 });
  const { deps, calls } = fakeDeps({ implement: 'half' });
  await round(ws, deps);
  let t = readTasks(ws).tasks[0];
  assert.equal(t.status, 'todo');
  assert.match(t.notes, /verify failed/);
  assert.match(repo.git('status', '--porcelain'), /scratch.txt/, 'a retry keeps its own leftovers');
  await round(ws, deps);
  t = readTasks(ws).tasks[0];
  assert.equal(t.status, 'blocked');
  assert.equal(calls.review, 0, 'reviewer never runs when verify fails');
  assert.equal(repo.git('status', '--porcelain'), '', 'blocked work is stashed so the next task starts clean');
  assert.match(repo.git('stash', 'list'), /loop-kit blocked A/);
  assert.equal(calls.notify.at(-1).kind, 'blocked');
});

test('a question parks the task as needs-human, notifies, and the loop moves on', async () => {
  const { ws } = workspace([task('A'), task('B')]);
  const { deps, calls } = fakeDeps({ implement: (n) => (n === 1 ? 'question' : 'write') });
  await round(ws, deps);
  let doc = readTasks(ws);
  assert.equal(doc.tasks[0].status, 'needs-human');
  assert.equal(doc.tasks[0].question, 'Show refund line?');
  assert.equal(calls.notify[0].kind, 'needs-human');
  await round(ws, deps);
  doc = readTasks(ws);
  assert.equal(doc.tasks[1].status, 'done');
  const end = await round(ws, deps);
  assert.equal(end.state, 'waiting');
});

test('reviewer fail sends the task back with the reasons; a later pass finishes it', async () => {
  const { ws } = workspace([task('A')]);
  const { deps } = fakeDeps({ review: (n) => (n === 1 ? 'fail' : 'pass') });
  await round(ws, deps);
  let t = readTasks(ws).tasks[0];
  assert.equal(t.status, 'todo');
  assert.match(t.notes, /review failed: missing error code/);
  await round(ws, deps);
  t = readTasks(ws).tasks[0];
  assert.equal(t.status, 'done');
});

test('an agent that writes no result counts as a failed attempt', async () => {
  const { ws } = workspace([task('A')]);
  const { deps } = fakeDeps({ implement: 'no-result' });
  await round(ws, deps);
  const t = readTasks(ws).tasks[0];
  assert.equal(t.status, 'todo');
  assert.match(t.notes, /no result/);
});

test('the STOP file stops the loop before any work', async () => {
  const { ws } = workspace([task('A')]);
  writeFileSync(paths(ws).stop, '');
  const { deps, calls } = fakeDeps();
  const r = await round(ws, deps);
  assert.equal(r.state, 'stopped');
  assert.equal(calls.implement, 0);
});

test('the run budget stops the loop', async () => {
  const { ws } = workspace([task('A'), task('B')], { budget: { perTaskUsd: 3, perRunUsd: 1 } });
  const { deps, calls } = fakeDeps({ cost: 0.5 });
  await round(ws, deps);
  const r = await round(ws, deps);
  assert.equal(r.state, 'budget');
  assert.equal(calls.implement, 1);
});

test('a dirty repo at the start of a task is refused, not committed into the task', async () => {
  const { ws, repo } = workspace([task('A')]);
  repo.git('switch', '-q', '-c', 'loop/demo');
  writeFileSync(join(repo.dir, 'stray.txt'), 'someone else\n');
  repo.git('add', 'stray.txt');
  const { deps, calls } = fakeDeps();
  const r = await round(ws, deps);
  assert.equal(r.state, 'error');
  assert.match(r.message, /uncommitted changes/);
  assert.equal(calls.implement, 0);
  assert.ok(existsSync(join(repo.dir, 'stray.txt')));
});

test('leftovers of a different task are stashed before the next task starts', async () => {
  const { ws, repo } = workspace([task('A'), task('B')], { maxAttempts: 3 });
  const { deps } = fakeDeps({ implement: (n) => (n === 1 ? 'half' : 'write') });
  await round(ws, deps); // A fails, leaves scratch.txt
  // a human (through the desk) skips A, so B runs next
  const { updateTasks } = await import('../plugin/lib/workspace.mjs');
  await updateTasks(ws, (doc) => { doc.tasks[0].status = 'skipped'; });
  await round(ws, deps);
  assert.equal(readTasks(ws).tasks[1].status, 'done');
  assert.doesNotMatch(repo.git('show', '--stat', 'HEAD'), /scratch.txt/, 'A\'s leftovers are not in B\'s commit');
  assert.match(repo.git('stash', 'list'), /loop-kit leftovers A/);
});

test('an auth or credit error stops the loop without using up an attempt', async () => {
  const { ws } = workspace([task('A')]);
  const { deps } = fakeDeps();
  deps.runAgent = async () => ({ costUsd: 0, error: 'Credit balance is too low' });
  const r = await round(ws, deps);
  assert.equal(r.state, 'error');
  assert.match(r.message, /Credit balance is too low/);
  const t = readTasks(ws).tasks[0];
  assert.equal(t.status, 'todo');
  assert.equal(t.attempts, 0);
});

test('a rate limit backs off without using up an attempt', async () => {
  const { ws } = workspace([task('A')]);
  const { deps } = fakeDeps();
  deps.runAgent = async () => ({ costUsd: 0, error: 'API Error: 529 Overloaded' });
  const r = await round(ws, deps);
  assert.equal(r.state, 'backoff');
  const t = readTasks(ws).tasks[0];
  assert.equal(t.status, 'todo');
  assert.equal(t.attempts, 0);
});

test('tokens from each agent call add up per task and per run; a token budget stops the loop', async () => {
  const { ws } = workspace([task('A'), task('B')], { budget: { perTaskUsd: 3, perRunUsd: 50, tokens: 1500 } });
  const { deps } = fakeDeps();
  const inner = deps.runAgent;
  deps.runAgent = async (a) => ({ ...(await inner(a)), tokens: { input: 400, output: 100, cacheRead: 200, cacheWrite: 0, total: 700 } });
  await round(ws, deps);
  const doc = readTasks(ws);
  assert.equal(doc.tokens.total, 1400);
  assert.equal(doc.tokens.output, 200);
  assert.equal(doc.tasks[0].tokens.total, 1400);
  assert.equal(doc.tasks[0].tokensByRole.review.total, 700);
  assert.equal((await round(ws, deps)).state, 'continue');
  const r = await round(ws, deps);
  assert.equal(r.state, 'budget');
  assert.match(r.message, /token budget/);
});

test('a failure records which gate failed', async () => {
  const { ws } = workspace([task('A'), task('B')]);
  const { deps } = fakeDeps({ implement: 'nothing' });
  await round(ws, deps);
  assert.equal(readTasks(ws).tasks[0].failedAt, 'verify');
  const d2 = fakeDeps({ review: 'fail' });
  await updateTasksForTest(ws);
  await round(ws, d2.deps);
  assert.equal(readTasks(ws).tasks[1].failedAt, 'review');
});
async function updateTasksForTest(ws) {
  const { updateTasks } = await import('../plugin/lib/workspace.mjs');
  await updateTasks(ws, (doc) => { doc.tasks[0].status = 'skipped'; });
}
