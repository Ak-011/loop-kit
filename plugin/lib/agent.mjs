// Runs one fresh, headless Claude Code process for one role on one task.
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { killTree } from './exec.mjs';
import { tmpdir } from 'node:os';

// Hooks and permissions that apply only to loop agents (passed with --settings),
// so a person's normal Claude Code sessions are untouched.
export function loopSettings(kitRoot) {
  const hook = { hooks: [{ type: 'command', command: `node "${kitRoot}/hooks/event.mjs"`, timeout: 10 }] };
  const events = ['PreToolUse', 'PostToolUse', 'SubagentStop', 'Notification', 'Stop'];
  return {
    permissions: { deny: ['Bash(git push *)', 'Bash(git push)'] },
    hooks: Object.fromEntries(events.map((e) => [e, [hook]])),
  };
}

// Agents must not inherit the parent Claude session's identity (when the loop is started
// from inside Claude Code), and by default use the logged-in subscription, not an API key.
const SESSION_VARS = /^(CLAUDECODE|CLAUDE_PID|CLAUDE_CODE_(SESSION_ID|CHILD_SESSION|CHILD_NOTES_DIR|MESSAGING_.*|ENTRYPOINT|SESSION_ATTENDED|EXECPATH))$/;
export function agentEnv(base, { useApiKey = false } = {}) {
  const env = {};
  for (const [k, v] of Object.entries(base)) {
    if (SESSION_VARS.test(k)) continue;
    if (!useApiKey && (k === 'ANTHROPIC_API_KEY' || k === 'ANTHROPIC_AUTH_TOKEN')) continue;
    env[k] = v;
  }
  return env;
}

export function claudeArgs({ budgetUsd, permissionMode, model, settings, addDirs = [] }) {
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--max-budget-usd', String(budgetUsd), '--permission-mode', permissionMode, '--settings', JSON.stringify(settings)];
  for (const d of addDirs) args.push('--add-dir', d);
  if (model) args.push('--model', model);
  return args;
}

export function runClaude({ claudeBin = 'claude', cwd, prompt, resultPath, ws, task, role, attempt, budgetUsd, permissionMode, model, timeoutMs, kitRoot, useApiKey = false, signal }) {
  const args = claudeArgs({ budgetUsd, permissionMode, model, settings: loopSettings(kitRoot), addDirs: [ws] });
  const logs = join(ws, '.loop', 'logs');
  mkdirSync(logs, { recursive: true });
  const logFile = join(logs, `${task.id}-${attempt}-${role}.json`);
  return new Promise((resolve) => {
    const child = spawn(claudeBin, args, {
      cwd,
      env: { ...agentEnv(process.env, { useApiKey }), LOOP_KIT_RUN: ws, LOOP_KIT_TASK: task.id, LOOP_KIT_ROLE: role, LOOP_KIT_RESULT: resultPath },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (b) => {
      out += b;
      if (out.length > 4_000_000) out = out.slice(-2_000_000);
    });
    child.stderr.on('data', (b) => {
      err += b;
      if (err.length > 50_000) err = err.slice(-20_000);
    });
    let timedOut = false;
    let preempted = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    signal?.addEventListener('abort', () => {
      preempted = true;
      killTree(child);
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ costUsd: 0, error: `could not start claude: ${e.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (preempted) return resolve({ costUsd: 0, error: 'preempted by you' });
      writeFileSync(logFile, out || JSON.stringify({ exitCode: code, stderr: err.slice(-4000) }));
      if (timedOut) return resolve({ costUsd: 0, error: `timed out after ${Math.max(1, Math.round(timeoutMs / 60000))} min` });
      const events = jsonLines(out);
      const parsed = [...events].reverse().find((e) => e.type === 'result') ?? lastJson(out);
      const rate = [...events].reverse().find((e) => e.type === 'rate_limit_event');
      const rateLimits = rate ? parseRateLimits(rate.rate_limit_info) : null;
      const costUsd = Number(parsed?.total_cost_usd) || 0;
      if (!parsed) return resolve({ costUsd, rateLimits, error: `claude exited ${code} without json output: ${err.slice(-300)}` });
      const u = parsed.usage ?? {};
      const tokens = { input: u.input_tokens ?? 0, output: u.output_tokens ?? 0, cacheRead: u.cache_read_input_tokens ?? 0, cacheWrite: u.cache_creation_input_tokens ?? 0 };
      tokens.total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
      resolve({ costUsd, tokens, rateLimits, error: parsed.is_error ? String(parsed.result || parsed.subtype || 'claude reported an error').slice(0, 500) : null });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
  });
}

function jsonLines(text) {
  const out = [];
  for (const line of text.split('\n')) {
    const t = line.trim();
    if (!t.startsWith('{')) continue;
    try {
      out.push(JSON.parse(t));
    } catch {}
  }
  return out;
}

// rate_limit_event.rate_limit_info -> { fiveHour: { pct, resetsAt }, sevenDay: { pct, resetsAt } }
export function parseRateLimits(info) {
  const w = info?.unifiedWindows;
  if (!w) return null;
  const one = (x) => (x ? { pct: Math.round((x.utilization <= 1 ? x.utilization * 100 : x.utilization) * 10) / 10, resetsAt: x.resetsAt ? new Date(x.resetsAt * 1000).toISOString() : null } : null);
  return { fiveHour: one(w.five_hour), sevenDay: one(w.seven_day) };
}

// A tiny headless call whose only purpose is to read the plan usage when no agent has run lately.
export function probeUsage({ claudeBin = 'claude', cwd = process.cwd(), timeoutMs = 90_000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(claudeBin, ['-p', '--output-format', 'stream-json', '--verbose', '--model', 'haiku', '--max-budget-usd', '0.05', '--tools', ''], {
      cwd,
      env: agentEnv(process.env),
      stdio: ['pipe', 'pipe', 'ignore'],
      detached: process.platform !== 'win32',
    });
    let out = '';
    child.stdout.on('data', (b) => (out += b));
    const timer = setTimeout(() => killTree(child), timeoutMs);
    child.on('error', () => (clearTimeout(timer), resolve(null)));
    child.on('close', () => {
      clearTimeout(timer);
      const rate = jsonLines(out).reverse().find((e) => e.type === 'rate_limit_event');
      resolve(rate ? parseRateLimits(rate.rate_limit_info) : null);
    });
    child.stdin.on('error', () => {});
    child.stdin.end('Reply with: ok');
  });
}

function lastJson(text) {
  const t = text.trim();
  try {
    return JSON.parse(t);
  } catch {}
  for (const line of t.split('\n').reverse()) {
    try {
      return JSON.parse(line);
    } catch {}
  }
  return null;
}

// One short question to a small model, no tools. Returns the answer text, or null.
// It runs without the person's own settings, CLAUDE.md files, skills or MCP servers: cheap, and nothing to get lost in.
export function askSmall({ prompt, system = 'Follow the instructions in the message exactly.', claudeBin = 'claude', timeoutMs = 90_000, budgetUsd = 0.05 }) {
  return new Promise((resolve) => {
    const args = ['-p', '--output-format', 'stream-json', '--verbose', '--model', 'haiku', '--max-budget-usd', String(budgetUsd), '--tools', '', '--system-prompt', system, '--setting-sources', '', '--disable-slash-commands', '--strict-mcp-config', '--no-session-persistence'];
    const child = spawn(claudeBin, args, {
      cwd: tmpdir(),
      env: agentEnv(process.env),
      stdio: ['pipe', 'pipe', 'ignore'],
      detached: process.platform !== 'win32',
    });
    let out = '';
    child.stdout.on('data', (b) => (out += b));
    const timer = setTimeout(() => killTree(child), timeoutMs);
    child.on('error', () => (clearTimeout(timer), resolve(null)));
    child.on('close', () => {
      clearTimeout(timer);
      const r = jsonLines(out).reverse().find((e) => e.type === 'result');
      resolve(r && !r.is_error && typeof r.result === 'string' ? r.result : null);
    });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
  });
}
