import { test } from 'node:test';
import assert from 'node:assert/strict';
import { prdProgress, answersByTask } from '../plugin/lib/monitor-state.mjs';

const PRD = `# Order editing
Intro text.

## 1. Remove line items
Merchants can remove items.

## 2. Totals and taxes
Recalculate.

## 3. Refunds
Refund lines.

## 4. Audit log
Every edit is logged.

## Decisions (made by Claude; change from the desk)
- a decision
`;

const t = (id, status, prd_ref, n = 2) => ({ id, status, prd_ref, acceptance: Array.from({ length: n }, (_, i) => `a${i}`) });

test('prdProgress groups tasks by PRD section and counts acceptance points', () => {
  const p = prdProgress(PRD, [t('A', 'done', '1. Remove line items'), t('B', 'todo', 'Remove line items', 3), t('C', 'done', '2. Totals and taxes'), t('D', 'skipped', '3. Refunds'), t('E', 'blocked', 'refunds')]);
  assert.equal(p.acceptanceTotal, 2 + 3 + 2 + 2); // skipped D not counted
  assert.equal(p.acceptanceDone, 4);
  assert.equal(p.pct, 44);
  const s1 = p.sections.find((s) => s.title === '1. Remove line items');
  assert.deepEqual(s1.tasks, ['A', 'B']);
  assert.equal(s1.done, 1);
  assert.equal(s1.total, 2);
  assert.equal(p.sections.find((s) => s.title === '2. Totals and taxes').state, 'done');
  assert.equal(p.sections.find((s) => s.title === '3. Refunds').state, 'blocked');
});

test('prdProgress flags PRD sections no task covers, but not the decisions section', () => {
  const p = prdProgress(PRD, [t('A', 'done', '1. Remove line items')]);
  assert.deepEqual(p.unplanned, ['2. Totals and taxes', '3. Refunds', '4. Audit log']);
  assert.ok(!p.sections.some((s) => /Decisions/.test(s.title)));
});

test('tasks without a prd_ref land in "Other"', () => {
  const p = prdProgress(PRD, [t('A', 'done', undefined)]);
  assert.deepEqual(p.sections.find((s) => s.title === 'Other').tasks, ['A']);
});

test('answersByTask splits answers.md into per-task entries plus notes for all', () => {
  const md = `# Answers from the human

## D-02 (2026-11-29T08:00:00.000Z)
Q: throw or Infinity?
A: throw

## ALL (2026-11-29T08:01:00.000Z)
sandbox only

## D-02 (2026-11-29T08:05:00.000Z)
hint: use RangeError
`;
  const a = answersByTask(md);
  assert.equal(a['D-02'].length, 2);
  assert.equal(a['D-02'][0].at, '2026-11-29T08:00:00.000Z');
  assert.match(a['D-02'][0].text, /A: throw/);
  assert.equal(a.ALL[0].text, 'sandbox only');
});
