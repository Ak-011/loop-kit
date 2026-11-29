import { test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, writeFileSync } from 'node:fs';
import { buildState, watchdog, tailLines } from '../plugin/lib/monitor-state.mjs';
import { paths } from '../plugin/lib/workspace.mjs';
import { workspace, task, tempDir } from './helpers.mjs';
import { join } from 'node:path';

test('tailLines returns the last n lines of a big file without reading it all', () => {
  const f = join(tempDir(), 'big.jsonl');
  for (let i = 0; i < 5000; i++) appendFileSync(f, JSON.stringify({ i, pad: 'x'.repeat(50) }) + '\n');
  const lines = tailLines(f, 3);
  assert.deepEqual(lines.map((l) => JSON.parse(l).i), [4997, 4998, 4999]);
  assert.deepEqual(tailLines(join(tempDir(), 'missing'), 3), []);
});

test('buildState summarises tasks, heartbeat, events and checks', () => {
  const { ws } = workspace([task('A', { status: 'done', spentUsd: 1.2 }), task('B', { status: 'needs-human', question: 'refund?' })]);
  const p = paths(ws);
  writeFileSync(p.heartbeat, JSON.stringify({ pid: process.pid, state: 'running', task: 'B', role: 'implement', round: 4, beatAt: '2026-11-29T10:00:00Z' }));
  appendFileSync(p.events, JSON.stringify({ at: '2026-11-29T10:00:05Z', task: 'B', event: 'PostToolUse', tool: 'Edit', detail: 'a.ts' }) + '\n');
  appendFileSync(p.checks, JSON.stringify({ at: '2026-11-29T09:59:00Z', task: 'A', cmd: 'npm test', code: 0, ms: 900 }) + '\n');
  const s = buildState(ws);
  assert.equal(s.run, 'demo');
  assert.equal(s.counts.done, 1);
  assert.equal(s.counts['needs-human'], 1);
  assert.equal(s.loop.alive, true);
  assert.equal(s.loop.task, 'B');
  assert.equal(s.events.at(-1).tool, 'Edit');
  assert.equal(s.lastEventAt, '2026-11-29T10:00:05Z');
  assert.equal(s.checks[0].code, 0);
  assert.equal(s.waitingOnYou[0].question, 'refund?');
  assert.equal(s.budget.perRunUsd, 50);
});

const base = (over = {}) => ({ loop: { alive: true, state: 'running', beatAt: '2026-11-29T10:00:00Z', ...over.loop }, lastEventAt: over.lastEventAt ?? '2026-11-29T10:00:00Z' });

test('watchdog: died when the loop process is gone mid-run', () => {
  assert.equal(watchdog(base({ loop: { alive: false } }), { now: Date.parse('2026-11-29T10:01:00Z'), stallMin: 10 }), 'died');
  assert.equal(watchdog(base({ loop: { alive: false, state: 'finished' } }), { now: Date.parse('2026-11-29T10:01:00Z'), stallMin: 10 }), null);
});

test('watchdog: stalled when a running loop shows no agent activity for stallMin', () => {
  const now = Date.parse('2026-11-29T10:11:00Z');
  assert.equal(watchdog(base(), { now, stallMin: 10 }), 'stalled');
  assert.equal(watchdog(base({ lastEventAt: '2026-11-29T10:05:00Z' }), { now, stallMin: 10 }), null);
  assert.equal(watchdog(base({ loop: { state: 'waiting' } }), { now, stallMin: 10 }), null, 'waiting on a human is not a stall');
});

test('monitorShouldExit: only after the loop has been over for idleMin', async () => {
  const { monitorShouldExit } = await import('../plugin/lib/monitor-state.mjs');
  const now = Date.parse('2026-11-29T11:00:00Z');
  const s = (state, alive, beatAt) => ({ loop: { state, alive, beatAt } });
  assert.equal(monitorShouldExit(s('finished', false, '2026-11-29T10:00:00Z'), { now, idleMin: 30 }), true);
  assert.equal(monitorShouldExit(s('finished', false, '2026-11-29T10:45:00Z'), { now, idleMin: 30 }), false);
  assert.equal(monitorShouldExit(s('running', true, '2026-11-29T09:00:00Z'), { now, idleMin: 30 }), false);
  assert.equal(monitorShouldExit(s('waiting', true, '2026-11-29T09:00:00Z'), { now, idleMin: 30 }), false);
});

test('watchdog treats a pending (hold window) loop like waiting', () => {
  const now = Date.parse('2026-11-29T10:30:00Z');
  assert.equal(watchdog(base({ loop: { state: 'pending' } }), { now, stallMin: 10 }), null);
  assert.equal(watchdog(base({ loop: { state: 'pending', alive: false } }), { now, stallMin: 10 }), 'died');
});
