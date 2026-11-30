import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseCommand, runCommand, fromLoop, startInbox, askLoop } from '../plugin/lib/inbox.mjs';
import { actions } from '../plugin/lib/notify.mjs';
import { readTasks } from '../plugin/lib/workspace.mjs';
import { workspace, task } from './helpers.mjs';

const doc = (tasks) => ({ tasks });

test('parseCommand reads the commands people type on the phone', () => {
  const d = doc([task('FE-03', { status: 'needs-human', question: 'Sandbox?' }), task('FE-04')]);
  assert.deepEqual(parseCommand('status', d), { cmd: 'status' });
  assert.deepEqual(parseCommand('fe-03 yes, sandbox only', d), { cmd: 'answer', id: 'FE-03', text: 'yes, sandbox only' });
  assert.deepEqual(parseCommand('FE-04: use the old api', d), { cmd: 'hint', id: 'FE-04', text: 'use the old api' });
  assert.deepEqual(parseCommand('retry fe-04', d), { cmd: 'retry', id: 'FE-04', text: '' });
  assert.deepEqual(parseCommand('skip FE-04 not needed', d), { cmd: 'skip', id: 'FE-04', text: 'not needed' });
  assert.deepEqual(parseCommand('pause FE-04', d), { cmd: 'pause-task', id: 'FE-04' });
  assert.deepEqual(parseCommand('pause', d), { cmd: 'pause' });
  assert.deepEqual(parseCommand('note use the sandbox store', d), { cmd: 'note', text: 'use the sandbox store' });
  assert.deepEqual(parseCommand('stop', d), { cmd: 'stop' });
  assert.match(parseCommand('retry XX-9', d).error, /No task XX-9/);
});

test('with one open question, a plain reply answers it; "haan" approves only while the plan is on hold', () => {
  const d = doc([task('FE-03', { status: 'needs-human', question: 'Sandbox?' })]);
  assert.deepEqual(parseCommand('haan', d, { state: 'running' }), { cmd: 'answer', id: 'FE-03', text: 'haan' });
  assert.deepEqual(parseCommand('haan', d, { state: 'pending' }), { cmd: 'approve' });
  const two = doc([task('A-1', { status: 'needs-human' }), task('A-2', { status: 'needs-human' })]);
  assert.match(parseCommand('yes', two, { state: 'running' }).error, /Start your reply with the task id/);
  assert.deepEqual(parseCommand('Kitne percent kaam hogya h ??', doc([task('A-1')])), { cmd: 'status' });
  assert.deepEqual(parseCommand('FE-04 ka kya scene hai bhai', doc([task('A-1')])), { cmd: 'ask', text: 'FE-04 ka kya scene hai bhai' });
  assert.equal(parseCommand('triggered', doc([task('A-1')])), null, "ntfy's empty message is ignored");
});

test('runCommand answers a parked question and the task goes back to the queue', async () => {
  const { ws } = workspace([task('FE-03', { status: 'needs-human', question: 'Sandbox?' })]);
  const reply = await runCommand(ws, parseCommand('FE-03 sandbox only', readTasks(ws)));
  assert.match(reply, /FE-03 goes back in the queue/);
  assert.equal(readTasks(ws).tasks[0].status, 'todo');
  assert.match(readFileSync(join(ws, 'answers.md'), 'utf8'), /sandbox only/);
});

test('our own notifications on the topic are never run as commands', () => {
  assert.ok(fromLoop({ title: '[demo] FE-03 needs your answer', message: 'FE-03 x' }, 'demo'));
  assert.ok(fromLoop({ tags: ['question', 'loopkit'], message: 'retry FE-03' }, 'demo'));
  assert.ok(!fromLoop({ message: 'FE-03 yes' }, 'demo'));
});

test('notification buttons post commands back to the topic', () => {
  assert.equal(actions('blocked', '[demo] FE-03 blocked', 'https://ntfy.sh/t'), 'http, Retry, https://ntfy.sh/t, method=POST, body=retry FE-03, clear=true; http, Skip, https://ntfy.sh/t, method=POST, body=skip FE-03, clear=true');
  assert.match(actions('plan-ready', '[demo] plan ready', 'u'), /body=go.*body=stop/);
  assert.equal(actions('done', '[demo] A done', 'u'), null);
});

test('startInbox polls ntfy, runs phone messages, skips its own, replies, and remembers where it stopped', async () => {
  const { ws } = workspace([task('FE-03', { status: 'needs-human', question: 'Sandbox?' })]);
  const lines = [
    { id: 'm1', event: 'message', title: '[demo] FE-03 needs your answer', message: 'FE-03 asks', tags: ['question', 'loopkit'] },
    { id: 'm2', event: 'message', message: 'yes sandbox' },
    { id: 'k', event: 'keepalive' },
  ];
  const posts = [], gets = [];
  const fetchFn = async (url, init) => {
    if (init?.method === 'POST') { posts.push({ url, init }); return { ok: true, status: 200 }; }
    gets.push(url);
    const body = gets.length === 1 ? lines.map((l) => JSON.stringify(l)).join('\n') : '';
    return { ok: true, status: 200, text: async () => body };
  };
  const user = { notify: { channel: 'ntfy', ntfyTopic: 'loopkit-abc' } };
  const stop = startInbox({ ws, cfg: { run: 'demo' }, user, fetchFn, intervalMs: 20 });
  assert.equal(startInbox({ ws, cfg: { run: 'demo' }, user, fetchFn }), null, 'one inbox per run');
  await new Promise((r) => setTimeout(r, 120));
  stop();
  assert.match(gets[0], /^https:\/\/ntfy\.sh\/loopkit-abc\/json\?poll=1&since=\d+$/);
  assert.match(gets.at(-1), /since=m2$/);
  assert.equal(readTasks(ws).tasks[0].status, 'todo', 'the phone reply answered the question');
  assert.equal(posts.length, 1, 'one reply, nothing for our own message');
  assert.match(posts[0].init.body, /FE-03 goes back in the queue/);
  assert.equal(JSON.parse(readFileSync(join(ws, '.loop', 'inbox.json'), 'utf8')).since, 'm2');
});

test('status replies start with the percentage done', async () => {
  const { ws } = workspace([task('A', { status: 'done' }), task('B'), task('C'), task('D')]);
  assert.match(await runCommand(ws, { cmd: 'status' }), /^25% of tasks done \(1\/4\)/);
});

test('plain-language messages go to a small model, which may run safe commands but never skip or stop', async () => {
  const { ws } = workspace([task('FE-03', { status: 'blocked' })]);
  const say = (json) => async () => JSON.stringify(json);
  assert.equal(await askLoop(ws, 'kaisa chal raha', { ask: say({ reply: 'Sab theek', command: null }) }), 'Sab theek');
  const r = await askLoop(ws, 'FE-03 dobara try karo', { ask: say({ reply: 'Retrying', command: { cmd: 'retry', id: 'fe-03' } }) });
  assert.match(r, /fresh tries/);
  assert.equal(readTasks(ws).tasks[0].status, 'todo');
  const s = await askLoop(ws, 'FE-03 hata do', { ask: say({ reply: 'Ok', command: { cmd: 'skip', id: 'FE-03' } }) });
  assert.match(s, /Send "skip FE-03" yourself/);
  assert.equal(readTasks(ws).tasks[0].status, 'todo', 'not skipped');
  assert.match(await askLoop(ws, 'x', { ask: async () => null }), /Didn't get that/);
});

test('now <ID> [instead of <ID>] parses to a run-now command', async () => {
  const { parseCommand } = await import('../plugin/lib/inbox.mjs');
  const doc = { tasks: [{ id: 'FE-1', status: 'todo' }, { id: 'FE-2', status: 'doing' }] };
  assert.deepEqual(parseCommand('now fe-1', doc, null), { cmd: 'now', id: 'FE-1', replace: null });
  assert.deepEqual(parseCommand('now FE-1 instead of fe-2', doc, null), { cmd: 'now', id: 'FE-1', replace: 'FE-2' });
  assert.match(parseCommand('now FE-9', doc, null).error, /No task FE-9/);
});
