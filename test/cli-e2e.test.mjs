// End to end through the real CLI, with a fake `claude` binary standing in for the agents.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, chmodSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { tempDir, gitRepo } from './helpers.mjs';

const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'plugin', 'bin', 'loop-kit.mjs');

function fakeClaude() {
  const dir = tempDir('fakeclaude-');
  const bin = join(dir, 'claude');
  writeFileSync(
    bin,
    `#!/usr/bin/env node
const fs = require('fs'), path = require('path');
const args = process.argv.slice(2);
if (args.includes('--version')) { console.log('2.1.332 (Claude Code)'); process.exit(0); }
if (args.includes('--help')) { console.log('--max-budget-usd --settings --permission-mode --remote-control'); process.exit(0); }
let prompt = '';
process.stdin.on('data', d => prompt += d).on('end', () => {
  const role = process.env.LOOP_KIT_ROLE, id = process.env.LOOP_KIT_TASK, out = process.env.LOOP_KIT_RESULT;
  if (role === 'review') fs.writeFileSync(out, JSON.stringify({ verdict: 'pass' }));
  else if (id === 'Q' && !prompt.includes('A: use the blue one')) fs.writeFileSync(out, JSON.stringify({ outcome: 'question', question: 'Which colour?' }));
  else { fs.writeFileSync(path.join(process.cwd(), id + '.txt'), 'ok\\n'); fs.writeFileSync(out, JSON.stringify({ outcome: 'done', summary: 'made ' + id, learnings: 'fake learned ' + id })); }
  process.stdout.write(JSON.stringify({ type: 'result', is_error: false, total_cost_usd: 0.05, result: 'ok' }));
});
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

function setup(tasks) {
  const ws = tempDir('cliws-');
  const repo = gitRepo();
  const env = { ...process.env, LOOP_KIT_CLAUDE: fakeClaude(), LOOP_KIT_CONFIG: join(tempDir('cfg-'), 'config.json') };
  const run = (...a) => spawnSync(process.execPath, [CLI, ...a, '--ws', ws], { env, encoding: 'utf8' });
  assert.equal(spawnSync(process.execPath, [CLI, 'init', ws, '--run', 'demo'], { env, encoding: 'utf8' }).status, 0);
  writeFileSync(join(ws, 'loop.config.json'), JSON.stringify({ run: 'demo', pollSec: 1, repos: { app: { path: repo.dir, check: 'true' } } }));
  writeFileSync(join(ws, 'prd.md'), '# Demo PRD\n\nMake files.\n');
  writeFileSync(
    join(ws, 'tasks.json'),
    JSON.stringify({ prd: 'prd.md', tasks: tasks.map((id, i) => ({ id, repo: 'app', title: `make ${id}`, acceptance: [`${id}.txt exists`], depends_on: i ? [tasks[i - 1]] : [], verify: `test -f ${id}.txt`, status: 'todo', attempts: 0, notes: '' })) }),
  );
  return { ws, repo, env, run };
}

test('init → validate → start runs every task to done with local commits and no push', () => {
  const { ws, repo, run } = setup(['A', 'B']);
  assert.equal(run('validate').status, 0);
  const r = run('start', '--skip-checks', '--no-monitor');
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /loop ended: done/);
  const doc = JSON.parse(readFileSync(join(ws, 'tasks.json'), 'utf8'));
  assert.deepEqual(doc.tasks.map((t) => t.status), ['done', 'done']);
  assert.equal(doc.spentUsd, 0.2);
  assert.equal(repo.git('log', '--pretty=%s', '-2'), '[Feature]: B make B\n[Feature]: A make A');
  assert.equal(repo.git('rev-parse', '--abbrev-ref', 'HEAD'), 'loop/demo');
  assert.match(readFileSync(join(ws, 'progress.md'), 'utf8'), /fake learned B/);
  assert.match(run('status').stdout, /2\/2 done/);
});

test('a question parks the task; answering from the CLI resumes the running loop', async () => {
  const { ws, env, run } = setup(['Q']);
  const child = spawn(process.execPath, [CLI, 'start', '--skip-checks', '--no-monitor', '--ws', ws], { env });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const until = async (fn) => {
    for (let i = 0; i < 200; i++) {
      if (fn()) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error('timed out; output:\n' + out);
  };
  await until(() => /waiting/.test(out));
  assert.match(run('status').stdout, /WAITING ON YOU\n  Q: Which colour\?/);
  const a = run('answer', 'Q', 'use the blue one');
  assert.equal(a.status, 0, a.stderr);
  await new Promise((resolve) => child.on('exit', resolve));
  assert.match(out, /loop ended: done/);
  assert.equal(JSON.parse(readFileSync(join(ws, 'tasks.json'), 'utf8')).tasks[0].status, 'done');
});

test('start refuses a dirty repo the loop did not touch', () => {
  const { repo, run } = setup(['A']);
  writeFileSync(join(repo.dir, 'stray.txt'), 'x');
  const r = run('start', '--skip-checks', '--no-monitor');
  assert.equal(r.status, 1);
  assert.match(r.stdout + r.stderr, /uncommitted changes the loop did not make/);
});

test('answer for a task that did not ask fails with a clear message', () => {
  const { run } = setup(['A']);
  const r = run('answer', 'A', 'hello');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /A is todo, not waiting for an answer/);
});

test('start --hold announces the plan and approve starts it early', async () => {
  const { ws, env, run } = setup(['A']);
  const child = spawn(process.execPath, [CLI, 'start', '--skip-checks', '--no-monitor', '--hold', '5', '--ws', ws], { env });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  for (let i = 0; i < 200 && !/plan-ready/.test(out); i++) await new Promise((r) => setTimeout(r, 50));
  assert.match(out, /plan-ready: plan ready · 1 task\(s\) in app/);
  assert.match(run('status').stdout, /pending.*plan on hold/);
  assert.equal(run('approve').status, 0);
  await new Promise((resolve) => child.on('exit', resolve));
  assert.match(out, /loop ended: done/);
});

test('approve refuses when no plan is on hold', () => {
  const { run } = setup(['A']);
  const r = run('approve');
  assert.equal(r.status, 1);
  assert.match(r.stderr, /not holding a plan/);
});
