import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateTasks, pickNext, exitState, counts, recoverDoing } from '../plugin/lib/tasks.mjs';

const t = (id, extra = {}) => ({
  id,
  repo: 'app',
  title: `task ${id}`,
  acceptance: ['works'],
  depends_on: [],
  status: 'todo',
  attempts: 0,
  notes: '',
  ...extra,
});

test('validateTasks accepts a good file', () => {
  assert.deepEqual(validateTasks({ tasks: [t('A'), t('B', { depends_on: ['A'] })] }, ['app']), []);
});

test('validateTasks catches duplicate ids, unknown deps, unknown repos, bad status, empty acceptance', () => {
  const errs = validateTasks(
    {
      tasks: [
        t('A'),
        t('A'),
        t('B', { depends_on: ['Z'] }),
        t('C', { repo: 'nope' }),
        t('D', { status: 'weird' }),
        t('E', { acceptance: [] }),
      ],
    },
    ['app'],
  );
  const joined = errs.join('\n');
  assert.match(joined, /duplicate id A/);
  assert.match(joined, /B depends on unknown task Z/);
  assert.match(joined, /C uses unknown repo nope/);
  assert.match(joined, /D has invalid status weird/);
  assert.match(joined, /E has no acceptance criteria/);
});

test('validateTasks catches dependency cycles', () => {
  const errs = validateTasks({ tasks: [t('A', { depends_on: ['B'] }), t('B', { depends_on: ['A'] })] }, ['app']);
  assert.match(errs.join('\n'), /cycle/);
});

test('pickNext returns the first todo whose deps are done or skipped', () => {
  const doc = {
    tasks: [
      t('A', { status: 'done' }),
      t('B', { depends_on: ['C'] }),
      t('C', { status: 'blocked' }),
      t('D', { depends_on: ['A'] }),
    ],
  };
  assert.equal(pickNext(doc).id, 'D');
  doc.tasks[2].status = 'skipped';
  assert.equal(pickNext(doc).id, 'B');
});

test('pickNext returns null when nothing is runnable', () => {
  assert.equal(pickNext({ tasks: [t('A', { status: 'needs-human' })] }), null);
});

test('exitState: done when everything is done or skipped, waiting otherwise', () => {
  assert.equal(exitState({ tasks: [t('A', { status: 'done' }), t('B', { status: 'skipped' })] }), 'done');
  assert.equal(exitState({ tasks: [t('A', { status: 'done' }), t('B', { status: 'blocked' })] }), 'waiting');
  assert.equal(exitState({ tasks: [t('A')] }), 'runnable');
});

test('counts groups by status', () => {
  const c = counts({ tasks: [t('A', { status: 'done' }), t('B'), t('C')] });
  assert.equal(c.done, 1);
  assert.equal(c.todo, 2);
  assert.equal(c.total, 3);
});

test('recoverDoing puts tasks left in doing back to todo', () => {
  const doc = { tasks: [t('A', { status: 'doing' }), t('B', { status: 'done' })] };
  assert.equal(recoverDoing(doc), 1);
  assert.equal(doc.tasks[0].status, 'todo');
  assert.equal(doc.tasks[1].status, 'done');
});

test('pickNext skips paused tasks; exitState waits when only paused work is left', () => {
  const doc = { tasks: [t('A', { paused: true }), t('B')] };
  assert.equal(pickNext(doc).id, 'B');
  doc.tasks[1].status = 'done';
  assert.equal(pickNext(doc), null);
  assert.equal(exitState(doc), 'waiting');
  assert.equal(counts(doc).paused, 1);
});
