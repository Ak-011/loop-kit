// One round: pick the next task, run a fresh implementer, verify with commands,
// get an independent review, then commit, retry, park or block.
import { existsSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { paths, readTasks, updateTasks, appendProgress, appendJsonl, readJson } from './workspace.mjs';
import { pickNext, exitState } from './tasks.mjs';
import { git, gitOk } from './exec.mjs';
import { implementPrompt, reviewPrompt } from './prompts.mjs';
import { ensureWorktree, removeWorktree, shelveWorktree, linkNames, forkPoint } from './worktree.mjs';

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
  const repo = cfg.repos[picked.repo];
  try {
    prepareRepo(repo.path, cfg.branchName, doc.leftovers?.[picked.repo], picked.id);
  } catch (e) {
    return { state: 'error', message: e.message, task: picked.id };
  }
  return runPicked({ ws, cfg, deps, id: picked.id, mode: 'inplace', dir: repo.path });
}

// Parallel mode: the task works in its own worktree; its commit lands on the loop branch through `lock`.
export async function runInWorktree({ ws, cfg, deps, id, lock }) {
  const t = byId(readTasks(ws), id);
  let dir;
  try {
    dir = await ensureWorktree({ ws, cfg, repoName: t.repo, id, runShell: deps.runShell });
  } catch (e) {
    return { state: 'error', message: `${t.repo}: ${firstLine(e.message)}`, task: id };
  }
  return runPicked({ ws, cfg, deps, id, mode: 'worktree', dir, lock });
}

async function runPicked({ ws, cfg, deps, id, mode, dir, lock }) {
  const p = paths(ws);
  const repoName = byId(readTasks(ws), id).repo;
  // agents, prompts and checks see the folder the task works in
  const repo = { ...cfg.repos[repoName], path: dir };
  const tcfg = mode === 'inplace' ? cfg : { ...cfg, repos: { ...cfg.repos, [repoName]: repo } };
  let attempt = 0;
  await updateTasks(ws, (d) => {
    const t = byId(d, id);
    t.status = 'doing';
    t.attempts = (t.attempts ?? 0) + 1;
    t.startedAt ??= deps.now();
    attempt = t.attempts;
    if (mode === 'inplace') d.leftovers = { ...(d.leftovers ?? {}), [repoName]: id };
  });
  const task = byId(readTasks(ws), id);
  mkdirSync(p.results, { recursive: true });
  const ctx = { ws, cfg: tcfg, deps, task, repoName, repo, attempt, mode, main: cfg.repos[repoName], lock };

  // 1. implement
  const implResult = join(p.results, `${task.id}-${attempt}-implement.json`);
  rmSync(implResult, { force: true });
  const impl = await callAgent(ctx, 'implement', implementPrompt({ ws, cfg: tcfg, task, repoName, resultPath: implResult }), implResult);
  if (impl.error) return agentError(ctx, 'implementer', impl.error);
  const result = impl.result;
  if (!result) return fail(ctx, 'agent wrote no result file');
  if (result.outcome === 'question') return park(ctx, String(result.question || result.summary || 'question without text'));
  if (result.outcome !== 'done') return fail(ctx, `agent stuck: ${result.summary ?? result.outcome}`);

  // 2. verify: the loop runs the commands itself, it never trusts "tests pass" from the agent
  const commands = [...new Set([task.verify, repo.check].filter(Boolean))];
  for (const cmd of commands) {
    const r = await deps.runShell(cmd, { cwd: repo.path, timeoutMs: cfg.verifyTimeoutMin * 60_000, task: task.id });
    appendJsonl(p.checks, { at: deps.now(), task: task.id, attempt, cmd, code: r.code, ms: r.ms });
    if (r.code !== 0) return fail(ctx, `verify failed (${cmd}, exit ${r.code}):\n${tail(r.output, 1500)}`);
  }

  // 3. independent review of the diff against the acceptance criteria
  git(repo.path, 'add', '-A');
  if (mode === 'worktree') gitOk(repo.path, 'reset', '-q', '--', ...linkNames(ctx.main)); // never commit the borrowed links
  const diff = git(repo.path, 'diff', '--cached');
  const reviewResult = join(p.results, `${task.id}-${attempt}-review.json`);
  rmSync(reviewResult, { force: true });
  const rev = await callAgent(
    ctx,
    'review',
    reviewPrompt({ ws, cfg: tcfg, task, repoName, diff: diff.length > MAX_DIFF ? diff.slice(0, MAX_DIFF) + '\n…(diff cut)…' : diff, resultPath: reviewResult }),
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
    const r = await deps.runShell(`git commit -q -m ${shellQuote(msg)}`, { cwd: repo.path, timeoutMs: 15 * 60_000, task: task.id });
    if (r.code !== 0) return fail(ctx, `commit refused by the repo's hooks:\n${tail(r.output, 1500)}`);
    sha = git(repo.path, 'rev-parse', '--short', 'HEAD');
    if (mode === 'worktree') {
      const ig = await integrate(ctx, forkPoint(repo.path, cfg.branchName), git(repo.path, 'rev-parse', 'HEAD'));
      if (ig.dirty) return fail(ctx, ig.dirty);
      if (ig.retry) return retryOnLatest(ctx, ig.retry);
      sha = ig.sha;
    }
  }
  if (mode === 'worktree') removeWorktree(ctx.main, repo.path);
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
      keepLeftovers(ctx, d);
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
    keepLeftovers(ctx, d);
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
      shelve(ctx, 'blocked');
      clearLeftovers(d, repoName, task.id);
    } else {
      t.status = 'todo';
      keepLeftovers(ctx, d);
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
    shelve(ctx, 'parked');
    clearLeftovers(d, repoName, task.id);
  });
  await deps.notify({ kind: 'needs-human', title: `${task.id} needs your answer`, message: question });
  return { state: 'continue', task: task.id, outcome: 'needs-human' };
}

// Cherry-pick the task's commits (base..head, usually one) onto the loop branch in the main
// checkout. When another task landed since this one started, the repo check runs again on the combined code.
async function integrate(ctx, base, fullSha) {
  const { cfg, deps, task, main, ws } = ctx;
  return ctx.lock(async () => {
    if (isDirty(main.path)) return { dirty: `commit: ${main.path} has uncommitted changes the loop did not make; commit or stash them` };
    const head = git(main.path, 'rev-parse', 'HEAD');
    try {
      git(main.path, 'cherry-pick', `${base}..${fullSha}`);
    } catch (e) {
      gitOk(main.path, 'cherry-pick', '--abort');
      return { retry: `conflicts with work that landed meanwhile: ${firstLine(String(e.stderr || e.message))}` };
    }
    if (head !== base && main.check) {
      const r = await deps.runShell(main.check, { cwd: main.path, timeoutMs: cfg.verifyTimeoutMin * 60_000, task: task.id });
      appendJsonl(paths(ws).checks, { at: deps.now(), task: task.id, attempt: ctx.attempt, cmd: `${main.check} (after merging)`, code: r.code, ms: r.ms });
      if (r.code !== 0) {
        git(main.path, 'reset', '-q', '--hard', head);
        return { retry: `the repo check failed after merging with work that landed meanwhile:\n${tail(r.output, 1200)}` };
      }
    }
    return { sha: git(main.path, 'rev-parse', '--short', 'HEAD') };
  });
}

// Start the task again on the newest loop branch. The first two times it does not use up a try.
async function retryOnLatest(ctx, reason) {
  const { ws, task, repo, main } = ctx;
  let counts = false;
  await updateTasks(ws, (d) => {
    const t = byId(d, task.id);
    t.conflicts = (t.conflicts ?? 0) + 1;
    counts = t.conflicts > 2;
  });
  if (counts) {
    // keep the work as a patch, then let the next try start from the newest code
    shelveWorktree(ws, main, repo.path, task.id, `conflict-${ctx.attempt}`, ctx.cfg.branchName);
    return fail(ctx, `commit: ${reason}`);
  }
  removeWorktree(main, repo.path);
  await updateTasks(ws, (d) => {
    const t = byId(d, task.id);
    t.status = 'todo';
    t.attempts = Math.max(0, (t.attempts ?? 1) - 1);
    t.notes = trimNotes(`${t.notes ?? ''}\n[retry on latest] ${firstLine(reason)}`);
  });
  return { state: 'continue', task: task.id, outcome: 'retry-latest' };
}

// Put a task's unfinished work aside (parked or blocked).
function shelve(ctx, label) {
  if (ctx.mode === 'worktree') { if (existsSync(ctx.repo.path)) shelveWorktree(ctx.ws, ctx.main, ctx.repo.path, ctx.task.id, label, ctx.cfg.branchName); }
  else stashIfDirty(ctx.repo.path, `loop-kit ${label} ${ctx.task.id}`);
}
// Only the in-place mode tracks leftovers in the shared checkout.
const keepLeftovers = (ctx, d) => { if (ctx.mode === 'inplace' && !isDirty(ctx.repo.path)) clearLeftovers(d, ctx.repoName, ctx.task.id); };

export function prepareRepo(dir, branch, leftoverOwner, taskId) {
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
