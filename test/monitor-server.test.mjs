import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { startMonitor } from '../plugin/monitor/server.mjs';
import { readTasks, paths } from '../plugin/lib/workspace.mjs';
import { workspace, task } from './helpers.mjs';

async function boot(tasks) {
  const { ws } = workspace(tasks);
  const mon = await startMonitor(ws, { port: 0, log: () => {}, exitWhenIdle: false });
  const html = await (await fetch(mon.url + '/')).text();
  const token = html.match(/name="loop-token" content="([0-9a-f]{32,})"/)?.[1];
  const post = (body, { tok = token, origin = mon.url, host } = {}) =>
    fetch(mon.url + '/api/action', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(tok ? { 'X-Loop-Token': tok } : {}), ...(origin ? { Origin: origin } : {}), ...(host ? { Host: host } : {}) },
      body: JSON.stringify(body),
    });
  return { ws, mon, token, post };
}

test('the page carries a random action token', async () => {
  const { mon, token } = await boot([task('A')]);
  try {
    assert.ok(token, 'token meta present');
  } finally {
    mon.close();
  }
});

test('actions are refused without the token or from another origin', async () => {
  const { mon, post } = await boot([task('A', { status: 'needs-human', question: 'q?' })]);
  try {
    assert.equal((await post({ action: 'answer', id: 'A', text: 'x' }, { tok: null })).status, 403);
    assert.equal((await post({ action: 'answer', id: 'A', text: 'x' }, { tok: 'f'.repeat(32) })).status, 403);
    assert.equal((await post({ action: 'answer', id: 'A', text: 'x' }, { origin: 'https://evil.example' })).status, 403);
  } finally {
    mon.close();
  }
});

test('answer, note, skip and retry change the workspace', async () => {
  const { ws, mon, post } = await boot([task('A', { status: 'needs-human', question: 'refund?' }), task('B', { status: 'blocked', attempts: 3 }), task('C')]);
  try {
    let r = await post({ action: 'answer', id: 'A', text: 'show it under the total' });
    assert.equal(r.status, 200, await r.clone().text());
    assert.equal(readTasks(ws).tasks[0].status, 'todo');
    assert.match(readFileSync(paths(ws).answers, 'utf8'), /A: show it under the total/);
    assert.equal((await post({ action: 'retry', id: 'B' })).status, 200);
    assert.equal(readTasks(ws).tasks[1].attempts, 0);
    assert.equal((await post({ action: 'skip', id: 'C', text: 'not needed' })).status, 200);
    assert.equal(readTasks(ws).tasks[2].status, 'skipped');
    assert.equal((await post({ action: 'note', text: 'sandbox store only' })).status, 200);
    assert.match(readFileSync(paths(ws).answers, 'utf8'), /## ALL .*\nsandbox store only/);
  } finally {
    mon.close();
  }
});

test('bad input gets a 400 with the reason; approve without a hold gets a 409', async () => {
  const { mon, post } = await boot([task('A')]);
  try {
    let r = await post({ action: 'skip', id: 'ZZ' });
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /no task ZZ/);
    r = await post({ action: 'answer', id: 'A', text: 'x' });
    assert.equal(r.status, 400);
    assert.match((await r.json()).error, /not waiting for an answer/);
    assert.equal((await post({ action: 'note', text: 'x'.repeat(5000) })).status, 400);
    assert.equal((await post({ action: 'rm -rf' })).status, 400);
    assert.equal((await post({ action: 'approve' })).status, 409);
  } finally {
    mon.close();
  }
});

test('stop writes the STOP file', async () => {
  const { ws, mon, post } = await boot([task('A')]);
  try {
    assert.equal((await post({ action: 'stop' })).status, 200);
    assert.ok(readFileSync(paths(ws).stop, 'utf8'));
  } finally {
    mon.close();
  }
});

test('state includes task details for the drawer', async () => {
  const { mon } = await boot([task('A', { notes: '[attempt 1] verify failed' })]);
  try {
    const s = await (await fetch(mon.url + '/api/state')).json();
    assert.deepEqual(s.tasks[0].acceptance, ['A.txt exists']);
    assert.equal(s.tasks[0].verify, 'test -f A.txt');
    assert.match(s.tasks[0].notes, /verify failed/);
  } finally {
    mon.close();
  }
});

test('pause/resume for a task and for the loop go through the action API', async () => {
  const { ws, mon, post } = await boot([task('A')]);
  try {
    assert.equal((await post({ action: 'pause-task', id: 'A' })).status, 200);
    assert.equal(readTasks(ws).tasks[0].paused, true);
    assert.equal((await post({ action: 'resume-task', id: 'A' })).status, 200);
    assert.equal(readTasks(ws).tasks[0].paused, undefined);
    assert.equal((await post({ action: 'pause' })).status, 200);
    assert.ok(readFileSync(paths(ws).pause, 'utf8'));
    assert.equal((await post({ action: 'resume' })).status, 200);
  } finally {
    mon.close();
  }
});

test('start refuses while a loop is alive', async () => {
  const { ws, mon, post } = await boot([task('A')]);
  try {
    const { writeJsonAtomic } = await import('../plugin/lib/workspace.mjs');
    writeJsonAtomic(paths(ws).heartbeat, { pid: process.pid, state: 'running' });
    const r = await post({ action: 'start' });
    assert.equal(r.status, 409);
  } finally {
    mon.close();
  }
});

test('the monitor probes plan usage when it is stale and no agent is running, not when fresh', async () => {
  const { ws } = workspace([task('A')]);
  let probes = 0;
  const probe = async () => { probes++; return { fiveHour: { pct: 12, resetsAt: 'x' }, sevenDay: { pct: 3, resetsAt: 'y' } }; };
  const mon = await startMonitor(ws, { port: 0, log: () => {}, exitWhenIdle: false, probeUsage: probe, usageCheckMs: 30 });
  try {
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(probes, 1, 'probed once, then fresh');
    const s = await (await fetch(mon.url + '/api/state')).json();
    assert.equal(s.usage.fiveHour.pct, 12);
    assert.equal(s.usage.source, 'probe');
  } finally {
    mon.close();
  }
});

test('hint adds a task-specific note the worker reads; hint with retry also requeues', async () => {
  const { ws, mon, post } = await boot([task('A', { status: 'blocked', attempts: 3 })]);
  try {
    assert.equal((await post({ action: 'hint', id: 'A', text: 'use Decimal for tax' })).status, 200);
    assert.match(readFileSync(paths(ws).answers, 'utf8'), /## A .*\nuse Decimal for tax/);
    assert.equal(readTasks(ws).tasks[0].status, 'blocked');
    assert.equal((await post({ action: 'hint', id: 'A', text: 'and round half up', retry: true })).status, 200);
    assert.equal(readTasks(ws).tasks[0].status, 'todo');
    assert.equal((await post({ action: 'hint', id: 'ZZ', text: 'x' })).status, 400);
  } finally {
    mon.close();
  }
});

test('state carries PRD progress and per-task conversation', async () => {
  const { ws, mon } = await boot([task('A', { prd_ref: 'Remove items' })]);
  try {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(paths(ws).prd, '# P\n\n## Remove items\nx\n');
    writeFileSync(paths(ws).answers, '# Answers\n\n## A (2026-11-29T08:00:00.000Z)\nhint here\n');
    const s = await (await fetch(mon.url + '/api/state')).json();
    assert.equal(s.prd.sections[0].title, 'Remove items');
    assert.equal(s.answers.A[0].text, 'hint here');
    assert.equal(s.tasks[0].prd_ref, 'Remove items');
  } finally {
    mon.close();
  }
});

test('prioritize, move and preempt go through the action API', async () => {
  const { ws, mon, post } = await boot([task('A'), task('B'), task('C')]);
  try {
    assert.equal((await post({ action: 'prioritize', id: 'C' })).status, 200);
    assert.deepEqual(readTasks(ws).tasks.map((t) => t.id), ['C', 'A', 'B']);
    assert.equal((await post({ action: 'move', id: 'C', before: 'B' })).status, 200);
    assert.deepEqual(readTasks(ws).tasks.map((t) => t.id), ['A', 'C', 'B']);
    const r = await post({ action: 'preempt', id: 'A' });
    assert.equal(r.status, 409, 'A is not running');
  } finally {
    mon.close();
  }
});

test('run-now puts a task first and, with replace, stops a running parallel worker', async () => {
  const { writeJsonAtomic } = await import('../plugin/lib/workspace.mjs');
  const { ws, mon, post } = await boot([task('A'), task('B'), task('C')]);
  try {
    let r = await post({ action: 'run-now', id: 'C', replace: 'A' });
    assert.equal(r.status, 409, 'nothing is running yet');
    writeJsonAtomic(paths(ws).heartbeat, { pid: process.pid, state: 'running', task: 'A', workers: [{ task: 'A', stage: 'implement' }, { task: 'B', stage: 'verify' }], maxParallel: 2 });
    r = await post({ action: 'run-now', id: 'C', replace: 'B' });
    assert.equal(r.status, 200);
    assert.equal(readTasks(ws).tasks[0].id, 'C');
    assert.match(readFileSync(paths(ws).preempt, 'utf8'), /^B$/m, 'B is told to stop');
    assert.equal((await post({ action: 'preempt', id: 'A' })).status, 200, 'any listed worker can be stopped');
    assert.match(readFileSync(paths(ws).preempt, 'utf8'), /^A$/m);
  } finally {
    mon.close();
  }
});
