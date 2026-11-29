import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, readFileSync, chmodSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { claudeArgs, loopSettings, runClaude } from '../plugin/lib/agent.mjs';
import { makeNotifier } from '../plugin/lib/notify.mjs';
import { tempDir } from './helpers.mjs';

const HOOK = join(dirname(fileURLToPath(import.meta.url)), '..', 'plugin', 'hooks', 'event.mjs');

test('loopSettings denies git push and wires every hook event to the event logger', () => {
  const s = loopSettings('/kit');
  assert.ok(s.permissions.deny.includes('Bash(git push *)'));
  for (const ev of ['PreToolUse', 'PostToolUse', 'SubagentStop', 'Notification', 'Stop']) {
    assert.match(s.hooks[ev][0].hooks[0].command, /\/kit\/hooks\/event\.mjs/);
  }
});

test('claudeArgs: print mode, json output, budget, permission mode, settings, optional model', () => {
  const a = claudeArgs({ budgetUsd: 2.5, permissionMode: 'auto', model: 'opus', settings: { x: 1 } });
  assert.deepEqual(a.slice(0, 4), ['-p', '--output-format', 'stream-json', '--verbose']);
  assert.equal(a[a.indexOf('--max-budget-usd') + 1], '2.5');
  assert.equal(a[a.indexOf('--permission-mode') + 1], 'auto');
  assert.equal(a[a.indexOf('--model') + 1], 'opus');
  assert.equal(JSON.parse(a[a.indexOf('--settings') + 1]).x, 1);
  assert.ok(!claudeArgs({ budgetUsd: 1, permissionMode: 'auto', settings: {} }).includes('--model'));
});

test('runClaude feeds the prompt on stdin, passes loop env, and reads cost from the json output', async () => {
  const bin = tempDir('bin-');
  const fake = join(bin, 'claude');
  writeFileSync(
    fake,
    `#!/usr/bin/env node
let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{
  require('fs').writeFileSync(process.env.LOOP_KIT_RESULT, JSON.stringify({outcome:'done', prompt:s, task:process.env.LOOP_KIT_TASK, run:process.env.LOOP_KIT_RUN}));
  process.stdout.write(JSON.stringify({type:'result', is_error:false, total_cost_usd:0.42, result:'ok'}));
});`,
  );
  chmodSync(fake, 0o755);
  const ws = tempDir('ws-');
  mkdirSync(join(ws, '.loop', 'logs'), { recursive: true });
  const resultPath = join(ws, 'r.json');
  const r = await runClaude({
    claudeBin: fake,
    cwd: ws,
    prompt: 'do task A',
    resultPath,
    ws,
    task: { id: 'A' },
    role: 'implement',
    attempt: 1,
    budgetUsd: 1,
    permissionMode: 'auto',
    timeoutMs: 20_000,
    kitRoot: '/kit',
  });
  assert.equal(r.costUsd, 0.42);
  const written = JSON.parse(readFileSync(resultPath, 'utf8'));
  assert.equal(written.prompt, 'do task A');
  assert.equal(written.task, 'A');
  assert.equal(written.run, ws);
  assert.ok(existsSync(join(ws, '.loop', 'logs', 'A-1-implement.json')));
});

test('runClaude reports a timeout as an error', async () => {
  const bin = tempDir('bin-');
  const fake = join(bin, 'claude');
  writeFileSync(fake, `#!/usr/bin/env node\nsetTimeout(()=>{}, 60000);`);
  chmodSync(fake, 0o755);
  const ws = tempDir('ws-');
  const r = await runClaude({ claudeBin: fake, cwd: ws, prompt: 'x', resultPath: join(ws, 'r.json'), ws, task: { id: 'A' }, role: 'implement', attempt: 1, budgetUsd: 1, permissionMode: 'auto', timeoutMs: 300, kitRoot: '/kit' });
  assert.match(r.error, /timed out/);
});

function runHook(input, env) {
  return spawnSync(process.execPath, [HOOK], { input: JSON.stringify(input), env: { PATH: process.env.PATH, ...env } });
}

test('event hook does nothing outside a loop run', () => {
  const ws = tempDir('ws-');
  const r = runHook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' } }, {});
  assert.equal(r.status, 0);
  assert.ok(!existsSync(join(ws, '.loop', 'events.jsonl')));
});

test('event hook logs a compact line inside a loop run', () => {
  const ws = tempDir('ws-');
  const r = runHook(
    { hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: { file_path: '/r/src/a.ts', old_string: 'x'.repeat(5000) }, session_id: 's1' },
    { LOOP_KIT_RUN: ws, LOOP_KIT_TASK: 'A', LOOP_KIT_ROLE: 'implement' },
  );
  assert.equal(r.status, 0);
  const line = JSON.parse(readFileSync(join(ws, '.loop', 'events.jsonl'), 'utf8').trim());
  assert.equal(line.task, 'A');
  assert.equal(line.role, 'implement');
  assert.equal(line.event, 'PostToolUse');
  assert.equal(line.tool, 'Edit');
  assert.equal(line.detail, '/r/src/a.ts');
  assert.ok(JSON.stringify(line).length < 400, 'no file contents in the log');
});

test('event hook blocks git push in any spelling inside a loop run', () => {
  const ws = tempDir('ws-');
  for (const command of ['git push origin main', 'git -C . push', 'cd x && git push --force']) {
    const r = runHook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } }, { LOOP_KIT_RUN: ws });
    assert.equal(r.status, 2, command);
    assert.match(r.stderr.toString(), /push/);
  }
  const ok = runHook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'git status' } }, { LOOP_KIT_RUN: ws });
  assert.equal(ok.status, 0);
});

test('notifier sends ntfy with title and priority, and filters kinds by notifyOn', async () => {
  const sent = [];
  const fetchFn = async (url, init) => {
    sent.push({ url, init });
    return { ok: true, status: 200 };
  };
  const ws = tempDir('ws-');
  const notify = makeNotifier({
    user: { notify: { channel: 'ntfy', ntfyTopic: 'loopkit-abc', ntfyServer: 'https://ntfy.sh' } },
    cfg: { notifyOn: ['needs-human'], run: 'demo' },
    ws,
    fetchFn,
  });
  await notify({ kind: 'done', title: 'A done', message: 'x' });
  await notify({ kind: 'needs-human', title: 'B needs your answer', message: 'Show refund?' });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, 'https://ntfy.sh/loopkit-abc');
  assert.equal(sent[0].init.headers.Title, '[demo] B needs your answer');
  assert.equal(sent[0].init.headers.Priority, 'high');
  assert.equal(sent[0].init.body, 'Show refund?\n\nReply here: B <your answer>', 'tells the person how to answer from the ntfy app');
  assert.match(sent[0].init.headers.Tags, /loopkit/, 'tagged, so the inbox never runs our own messages');
  assert.match(readFileSync(join(ws, '.loop', 'notifications.log'), 'utf8'), /B needs your answer/);
});

test('notifier posts a Slack webhook message', async () => {
  const sent = [];
  const notify = makeNotifier({
    user: { notify: { channel: 'slack', slackWebhook: 'https://hooks.slack.com/services/T/B/x' } },
    cfg: { notifyOn: ['blocked'], run: 'demo' },
    ws: tempDir('ws-'),
    fetchFn: async (url, init) => (sent.push({ url, body: JSON.parse(init.body) }), { ok: true }),
  });
  await notify({ kind: 'blocked', title: 'C blocked', message: 'verify failed' });
  assert.equal(sent[0].url, 'https://hooks.slack.com/services/T/B/x');
  assert.match(sent[0].body.text, /\[demo\] C blocked/);
  assert.match(sent[0].body.text, /verify failed/);
});

test('a failing notifier never throws into the loop', async () => {
  const notify = makeNotifier({
    user: { notify: { channel: 'ntfy', ntfyTopic: 't' } },
    cfg: { notifyOn: ['blocked'], run: 'demo' },
    ws: tempDir('ws-'),
    fetchFn: async () => {
      throw new Error('offline');
    },
  });
  await notify({ kind: 'blocked', title: 'x', message: 'y' });
});

test('agentEnv drops the parent Claude session identity and, by default, the API key', async () => {
  const { agentEnv } = await import('../plugin/lib/agent.mjs');
  const base = { PATH: '/bin', ANTHROPIC_API_KEY: 'k', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 's', CLAUDE_CODE_MESSAGING_SOCKET: 'x', CLAUDE_PID: '9', HOME: '/h' };
  const e = agentEnv(base, { useApiKey: false });
  assert.equal(e.PATH, '/bin');
  assert.equal(e.HOME, '/h');
  for (const k of ['ANTHROPIC_API_KEY', 'CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_MESSAGING_SOCKET', 'CLAUDE_PID']) assert.equal(e[k], undefined, k);
  assert.equal(agentEnv(base, { useApiKey: true }).ANTHROPIC_API_KEY, 'k');
});

test('runClaude reads token usage from the json output', async () => {
  const bin = tempDir('bin-');
  const fake = join(bin, 'claude');
  writeFileSync(fake, `#!/usr/bin/env node
process.stdin.resume(); process.stdin.on('end', () => process.stdout.write(JSON.stringify({ is_error: false, total_cost_usd: 0.1, usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 300, cache_creation_input_tokens: 40 } })));`);
  chmodSync(fake, 0o755);
  const ws = tempDir('ws-');
  const r = await runClaude({ claudeBin: fake, cwd: ws, prompt: 'x', resultPath: join(ws, 'r.json'), ws, task: { id: 'A' }, role: 'implement', attempt: 1, budgetUsd: 1, permissionMode: 'auto', timeoutMs: 20000, kitRoot: '/kit' });
  assert.deepEqual(r.tokens, { input: 10, output: 20, cacheRead: 300, cacheWrite: 40, total: 370 });
});

test('runClaude reads the plan rate limits from a stream-json rate_limit_event', async () => {
  const bin = tempDir('bin-');
  const fake = join(bin, 'claude');
  const lines = [
    { type: 'system', subtype: 'init' },
    { type: 'rate_limit_event', rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.7, resetsAt: 1795939800 }, seven_day: { utilization: 0.09, resetsAt: 1796410800 } } } },
    { type: 'result', is_error: false, total_cost_usd: 0.2, usage: { input_tokens: 1, output_tokens: 2 } },
  ].map((l) => JSON.stringify(l)).join('\n');
  writeFileSync(fake, `#!/usr/bin/env node\nprocess.stdin.resume(); process.stdin.on('end', () => process.stdout.write(${JSON.stringify(lines)}));`);
  chmodSync(fake, 0o755);
  const ws = tempDir('ws-');
  const r = await runClaude({ claudeBin: fake, cwd: ws, prompt: 'x', resultPath: join(ws, 'r.json'), ws, task: { id: 'A' }, role: 'implement', attempt: 1, budgetUsd: 1, permissionMode: 'auto', timeoutMs: 20000, kitRoot: '/kit' });
  assert.equal(r.costUsd, 0.2);
  assert.equal(r.tokens.total, 3);
  assert.deepEqual(r.rateLimits, { fiveHour: { pct: 70, resetsAt: '2026-11-29T08:10:00.000Z' }, sevenDay: { pct: 9, resetsAt: '2026-12-04T19:00:00.000Z' } });
});

test('runClaude stops the agent when its signal aborts', async () => {
  const bin = tempDir('bin-');
  const fake = join(bin, 'claude');
  writeFileSync(fake, `#!/usr/bin/env node\nsetTimeout(()=>{}, 60000);`);
  chmodSync(fake, 0o755);
  const ws = tempDir('ws-');
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 200);
  const t0 = Date.now();
  const r = await runClaude({ claudeBin: fake, cwd: ws, prompt: 'x', resultPath: join(ws, 'r.json'), ws, task: { id: 'A' }, role: 'implement', attempt: 1, budgetUsd: 1, permissionMode: 'auto', timeoutMs: 30000, kitRoot: '/kit', signal: ac.signal });
  assert.match(r.error, /preempted/);
  assert.ok(Date.now() - t0 < 5000);
});
