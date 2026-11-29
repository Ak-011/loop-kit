// One round: pick the next task, run a fresh implementer, verify with commands,
// get an independent review, then commit, retry, park or block.
import { existsSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { paths, readTasks, updateTasks, appendProgress, appendJsonl, readJson } from './workspace.mjs';
import { pickNext, exitState } from './tasks.mjs';
import { git, gitOk } from './exec.mjs';
import { implementPrompt, reviewPrompt } from './prompts.mjs';

const MAX_NOTES = 4000;
const MAX_DIFF = 60_000;

export async function runRound({ ws, cfg, deps }) {
  const p = paths(ws);
  if (existsSync(p.stop)) return { state: 'stopped' };

  const doc = readTasks(ws);
  if ((doc.spentUsd ?? 0) >= cfg.budget.perRunUsd) {
    return { state: 'budget', message: `run budget $${cfg.budget.perRunUsd} used up ($${round2(doc.spentUsd)})` };
  }
  if (cfg.budget.tokens && (doc.tokens?.total ?? 0) >= cfg.budget.tokens) {
    return { state: 'budget', message: `token budget ${cfg.budget.tokens} used up (${doc.tokens.total})` };
  }
  const exit = exitState(doc);
  if (exit !== 'runnable') return { state: exit };

  const picked = pickNext(doc);
  const repoName = picked.repo;
  const repo = cfg.repos[repoName];
  try {
    prepareRepo(repo.path, cfg.branchName, doc.leftovers?.[repoName], picked.id);
  } catch (e) {
    return { state: 'error', message: e.message, task: picked.id };
  }

  let attempt = 0;
  await updateTasks(ws, (d) => {
    const t = byId(d, picked.id);
    t.status = 'doing';
    t.attempts = (t.attempts ?? 0) + 1;
    t.startedAt ??= deps.now();
    attempt = t.attempts;
    d.leftovers = { ...(d.leftovers ?? {}), [repoName]: picked.id };
  });
  const task = byId(readTasks(ws), picked.id);
  mkdirSync(p.results, { recursive: true });
  const ctx = { ws, cfg, deps, task, repoName, repo, attempt };

  // 1. implement
  const implResult = join(p.results, `${task.id}-${attempt}-implement.json`);
  rmSync(implResult, { force: true });
  const impl = await callAgent(ctx, 'implement', implementPrompt({ ws, cfg, task, repoName, resultPath: implResult }), implResult);
  if (impl.error) return agentError(ctx, 'implementer', impl.error);
  const result = impl.result;
  if (!result) return fail(ctx, 'agent wrote no result file');
  if (result.outcome === 'question') return park(ctx, String(result.question || result.summary || 'question without text'));
  if (result.outcome !== 'done') return fail(ctx, `agent stuck: ${result.summary ?? result.outcome}`);

  // 2. verify: the loop runs the commands itself, it never trusts "tests pass" from the agent
  const commands = [...new Set([task.verify, repo.check].filter(Boolean))];
  for (const cmd of commands) {
    const r = await deps.runShell(cmd, { cwd: repo.path, timeoutMs: cfg.verifyTimeoutMin * 60_000 });
    appendJsonl(p.checks, { at: deps.now(), task: task.id, attempt, cmd, code: r.code, ms: r.ms });
    if (r.code !== 0) return fail(ctx, `verify failed (${cmd}, exit ${r.code}):\n${tail(r.output, 1500)}`);
  }

  // 3. independent review of the diff against the acceptance criteria
  git(repo.path, 'add', '-A');
  const diff = git(repo.path, 'diff', '--cached');
  const reviewResult = join(p.results, `${task.id}-${attempt}-review.json`);
  rmSync(reviewResult, { force: true });
  const rev = await callAgent(
    ctx,
    'review',
    reviewPrompt({ ws, cfg, task, repoName, diff: diff.length > MAX_DIFF ? diff.slice(0, MAX_DIFF) + '\n…(diff cut)…' : diff, resultPath: reviewResult }),
    reviewResult,
  );
  if (rev.error) return agentError(ctx, 'reviewer', rev.error);
  if (rev.result?.verdict !== 'pass') {
    const reasons = (rev.result?.reasons ?? ['reviewer wrote no verdict']).join('; ');
    return fail(ctx, `review failed: ${reasons}`);
  }

  // 4. commit (the repo's own commit hooks are one more gate)
  let sha = null;
  if (diff.trim()) {
    const msg = cfg.commitMessage.replaceAll('{id}', task.id).replaceAll('{title}', task.title);
    const r = await deps.runShell(`git commit -q -m ${shellQuote(msg)}`, { cwd: repo.path, timeoutMs: 15 * 60_000 });
    if (r.code !== 0) return fail(ctx, `commit refused by the repo's hooks:\n${tail(r.output, 1500)}`);
    sha = git(repo.path, 'rev-parse', '--short', 'HEAD');
  }
  await updateTasks(ws, (d) => {
    const t = byId(d, task.id);
    t.status = 'done';
    t.finishedAt = deps.now();
    t.commit = sha;
    t.summary = result.summary ?? '';
    clearLeftovers(d, repoName, task.id);
  });
  if (result.learnings) appendProgress(ws, `- ${task.id} (${repoName}): ${String(result.learnings).trim()}`);
  await deps.notify({ kind: 'done', title: `${task.id} done`, message: task.title });
  return { state: 'continue', task: task.id, outcome: 'done' };
}

async function callAgent(ctx, role, prompt, resultPath) {
  const { ws, cfg, deps, task, repo, repoName, attempt } = ctx;
  let cost = 0;
  let tokens = null;
  let error = null;
  try {
    const r = await deps.runAgent({ role, task, cwd: repo.path, prompt, resultPath, budgetUsd: cfg.budget.perTaskUsd, ws, cfg, repoName, attempt });
    cost = Number(r?.costUsd) || 0;
    tokens = r?.tokens ?? null;
    if (r?.error) error = r.error;
  } catch (e) {
    error = e.message;
  }
  await updateTasks(ws, (d) => {
    d.spentUsd = round2((d.spentUsd ?? 0) + cost);
    const t = byId(d, task.id);
    t.spentUsd = round2((t.spentUsd ?? 0) + cost);
    if (tokens) {
      d.tokens = addTokens(d.tokens, tokens);
      t.tokens = addTokens(t.tokens, tokens);
      t.tokensByRole = { ...(t.tokensByRole ?? {}), [role]: addTokens(t.tokensByRole?.[role], tokens) };
    }
  });
  let result = null;
  if (existsSync(resultPath)) {
    try {
      result = readJson(resultPath);
    } catch {
      result = null;
    }
  }
  return { result, error: result ? null : error };
}

const FATAL = /credit balance|invalid api key|authenticat|not logged in|\/login|unauthori[sz]ed|forbidden|billing|could not start claude|subscription/i;
const TRANSIENT = /rate.?limit|overloaded|\b529\b|\b503\b|ECONNRESET|ETIMEDOUT|EAI_AGAIN|network error|socket hang up/i;

export function classifyError(msg) {
  if (FATAL.test(msg)) return 'fatal';
  if (TRANSIENT.test(msg)) return 'transient';
  return null;
}

// An error about the environment (auth, credit, rate limit) is not the task's fault:
// give the attempt back and let the loop stop or back off.
async function agentError(ctx, who, error) {
  if (/preempted/.test(error)) {
    const { ws, task, repoName, repo } = ctx;
    await updateTasks(ws, (d) => {
      const t = byId(d, task.id);
      t.status = 'todo';
      t.attempts = Math.max(0, (t.attempts ?? 1) - 1);
      t.notes = trimNotes(`${t.notes ?? ''}\n[stopped by you] during ${who}`);
      if (!isDirty(repo.path)) clearLeftovers(d, repoName, task.id);
    });
    return { state: 'continue', task: task.id, outcome: 'preempted' };
  }
  const kind = classifyError(error);
  if (!kind) return fail(ctx, `${who} crashed: ${error}`);
  const { ws, task, repoName, repo } = ctx;
  await updateTasks(ws, (d) => {
    const t = byId(d, task.id);
    t.status = 'todo';
    t.attempts = Math.max(0, (t.attempts ?? 1) - 1);
    if (!isDirty(repo.path)) clearLeftovers(d, repoName, task.id);
  });
  return { state: kind === 'fatal' ? 'error' : 'backoff', message: `${who}: ${firstLine(error)}`, task: task.id };
}

async function fail(ctx, reason) {
  const { ws, cfg, deps, task, repoName, repo, attempt } = ctx;
  let blocked = false;
  await updateTasks(ws, (d) => {
    const t = byId(d, task.id);
    t.notes = trimNotes(`${t.notes ?? ''}\n[attempt ${attempt}] ${reason}`);
    t.failedAt = /^verify/.test(reason) ? 'verify' : /^review/.test(reason) ? 'review' : /^commit/.test(reason) ? 'commit' : 'implement';
    if (t.attempts >= cfg.maxAttempts) {
      blocked = true;
      t.status = 'blocked';
      t.blockedReason = firstLine(reason);
      stashIfDirty(repo.path, `loop-kit blocked ${task.id}`);
      clearLeftovers(d, repoName, task.id);
    } else {
      t.status = 'todo';
      if (!isDirty(repo.path)) clearLeftovers(d, repoName, task.id);
    }
  });
  if (blocked) {
    await deps.notify({ kind: 'blocked', title: `${task.id} blocked`, message: `${task.title}: ${firstLine(reason)}` });
  }
  return { state: 'continue', task: task.id, outcome: blocked ? 'blocked' : 'retry' };
}

async function park(ctx, question) {
  const { ws, deps, task, repoName, repo } = ctx;
  await updateTasks(ws, (d) => {
    const t = byId(d, task.id);
    t.status = 'needs-human';
    t.question = question;
    t.askedAt = deps.now();
    t.attempts = Math.max(0, (t.attempts ?? 1) - 1); // asking is not a failed attempt
    stashIfDirty(repo.path, `loop-kit parked ${task.id}`);
    clearLeftovers(d, repoName, task.id);
  });
  await deps.notify({ kind: 'needs-human', title: `${task.id} needs your answer`, message: question });
  return { state: 'continue', task: task.id, outcome: 'needs-human' };
}

function prepareRepo(dir, branch, leftoverOwner, taskId) {
  if (!gitOk(dir, 'rev-parse', '--git-dir')) throw new Error(`${dir} is not a git repository`);
  if (isDirty(dir)) {
    if (leftoverOwner && leftoverOwner !== taskId) {
      stashIfDirty(dir, `loop-kit leftovers ${leftoverOwner}`);
    } else if (!leftoverOwner) {
      throw new Error(`${dir} has uncommitted changes the loop did not make; commit or stash them, then start again`);
    }
  }
  const current = git(dir, 'rev-parse', '--abbrev-ref', 'HEAD');
  if (current !== branch) {
    if (gitOk(dir, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}`)) git(dir, 'switch', '-q', branch);
    else git(dir, 'switch', '-q', '-c', branch);
  }
}

function isDirty(dir) {
  return git(dir, 'status', '--porcelain') !== '';
}

function stashIfDirty(dir, message) {
  if (isDirty(dir)) git(dir, 'stash', 'push', '-q', '-u', '-m', message);
}

function clearLeftovers(doc, repoName, taskId) {
  if (doc.leftovers?.[repoName] === taskId) delete doc.leftovers[repoName];
}

const byId = (doc, id) => doc.tasks.find((t) => t.id === id);
const TOKEN_KEYS = ['input', 'output', 'cacheRead', 'cacheWrite', 'total'];
const addTokens = (a = {}, b = {}) => Object.fromEntries(TOKEN_KEYS.map((k) => [k, (a[k] ?? 0) + (b[k] ?? 0)]));
const round2 = (n) => Math.round(n * 100) / 100;
const tail = (s, n) => (s.length > n ? '…' + s.slice(-n) : s);
const firstLine = (s) => s.split('\n')[0].slice(0, 200);
const trimNotes = (s) => (s.length > MAX_NOTES ? '…' + s.slice(-MAX_NOTES) : s).trim();
const shellQuote = (s) => `'${s.replaceAll("'", `'\\''`)}'`;
