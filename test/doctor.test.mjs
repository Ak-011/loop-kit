import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseVersion, atLeast, wrapperScript, newTopic, checkWorkspace } from '../plugin/lib/doctor.mjs';
import { workspace, task } from './helpers.mjs';

test('parseVersion reads claude, node and git version strings', () => {
  assert.deepEqual(parseVersion('2.1.332 (Claude Code)'), [2, 1, 332]);
  assert.deepEqual(parseVersion('v22.19.0'), [22, 19, 0]);
  assert.deepEqual(parseVersion('git version 2.51.0'), [2, 51, 0]);
  assert.equal(parseVersion('nope'), null);
});

test('atLeast compares versions part by part', () => {
  assert.ok(atLeast([2, 1, 332], [2, 1, 0]));
  assert.ok(atLeast([3, 0, 0], [2, 9, 9]));
  assert.ok(!atLeast([2, 0, 9], [2, 1, 0]));
});

test('wrapperScript finds the newest installed plugin copy, with a dev override', () => {
  const s = wrapperScript();
  assert.match(s, /^#!\/bin\/sh/);
  assert.match(s, /LOOP_KIT_HOME/);
  assert.match(s, /\.claude\/plugins\/cache\/\*\/loop-kit\/\*\//);
  assert.match(s, /sort -V/, 'picks the highest version, not the newest folder date');
  assert.match(s, /exec node "\$R\/bin\/loop-kit\.mjs" "\$@"/);
});

test('newTopic is long and random enough to be a private ntfy topic', () => {
  const a = newTopic();
  assert.match(a, /^loopkit-[0-9a-f]{24}$/);
  assert.notEqual(a, newTopic());
});

test('checkWorkspace reports a clean, valid workspace as ok', () => {
  const { ws } = workspace([task('A')]);
  writeFileSync(join(ws, 'prd.md'), '# Real PRD\n\nOrder editing: remove line items.\n');
  const rows = checkWorkspace(ws);
  assert.ok(rows.every((r) => r.level !== 'error'), JSON.stringify(rows, null, 1));
});

test('checkWorkspace flags invalid tasks, missing repos and the placeholder PRD', () => {
  const { ws } = workspace([task('A', { repo: 'ghost' })]);
  writeFileSync(join(ws, 'prd.md'), '# PRD\n\nPaste or write the PRD here.\n');
  const cfgPath = join(ws, 'loop.config.json');
  writeFileSync(cfgPath, JSON.stringify({ run: 'demo', repos: { app: { path: '/no/such/dir', check: 'true' } } }));
  const errors = checkWorkspace(ws).filter((r) => r.level === 'error').map((r) => r.label).join('\n');
  assert.match(errors, /repo app/);
  assert.match(errors, /tasks\.json/);
  assert.match(errors, /prd\.md/);
});
