// A workspace is one folder per PRD: loop.config.json, prd.md, tasks.json,
// progress.md, answers.md, and .loop/ for machine state (events, logs, results).
import { readFileSync, writeFileSync, renameSync, mkdirSync, existsSync, appendFileSync, rmSync, statSync, chmodSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { homedir } from 'node:os';

export function paths(ws) {
  const state = join(ws, '.loop');
  return {
    ws,
    config: join(ws, 'loop.config.json'),
    prd: join(ws, 'prd.md'),
    tasks: join(ws, 'tasks.json'),
    progress: join(ws, 'progress.md'),
    answers: join(ws, 'answers.md'),
    state,
    events: join(state, 'events.jsonl'),
    checks: join(state, 'checks.log'),
    notifications: join(state, 'notifications.log'),
    results: join(state, 'results'),
    logs: join(state, 'logs'),
    stop: join(state, 'STOP'),
    approve: join(state, 'APPROVE'),
    pause: join(state, 'PAUSE'),
    preempt: join(state, 'PREEMPT'),
    usage: join(state, 'usage.json'),
    lock: join(state, 'lock'),
    heartbeat: join(state, 'loop.json'),
  };
}

export const DEFAULTS = {
  maxAttempts: 3,
  maxParallel: 2,
  budget: { perTaskUsd: 3, perRunUsd: 50 },
  branch: 'loop/{run}',
  commitMessage: '[Feature]: {id} {title}',
  agentTimeoutMin: 45,
  verifyTimeoutMin: 20,
  permissionMode: 'auto',
  model: null,
  monitorPort: 4400,
  stallMin: 10,
  pollSec: 30,
  backoffSec: 120,
  maxBackoffs: 10,
  useApiKey: false,
  usageProbeMin: 10,
  holdMin: 10,
  notifyOn: ['plan-ready', 'needs-human', 'blocked', 'waiting', 'finished', 'stopped', 'stalled', 'died', 'started'],
};

export function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

export function writeJsonAtomic(file, value) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n');
  renameSync(tmp, file);
}

export function findWorkspace(start = process.cwd()) {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, 'loop.config.json'))) return dir;
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

export function loadProject(ws) {
  const raw = readJson(paths(ws).config);
  const cfg = { ...DEFAULTS, ...raw, budget: { ...DEFAULTS.budget, ...(raw.budget ?? {}) } };
  if (!cfg.run || !/^[a-z0-9][a-z0-9-]*$/.test(cfg.run)) {
    throw new Error('loop.config.json: "run" must be a short kebab-case name, e.g. "order-edit"');
  }
  if (!cfg.repos || typeof cfg.repos !== 'object' || Object.keys(cfg.repos).length === 0) {
    throw new Error('loop.config.json: "repos" needs at least one repo');
  }
  const repos = {};
  for (const [name, r] of Object.entries(cfg.repos)) {
    if (!r.path) throw new Error(`loop.config.json: repo ${name} has no "path"`);
    if (!r.check) throw new Error(`loop.config.json: repo ${name} has no "check" command`);
    repos[name] = { method: 'none', ...r, path: resolve(ws, r.path) };
  }
  cfg.repos = repos;
  cfg.branchName = cfg.branch.replaceAll('{run}', cfg.run);
  return cfg;
}

// Per-person settings (notifier and its secrets). Never stored in a repo.
export function userConfigPath() {
  if (process.env.LOOP_KIT_CONFIG) return process.env.LOOP_KIT_CONFIG;
  const base = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
  return join(base, 'loop-kit', 'config.json');
}

export function loadUser() {
  const file = userConfigPath();
  if (!existsSync(file)) return { notify: { channel: 'none' } };
  return readJson(file);
}

export function saveUser(value) {
  const file = userConfigPath();
  writeJsonAtomic(file, value);
  chmodSync(file, 0o600); // holds the ntfy topic / Slack webhook: owner-only
}

// A tiny cross-process lock: mkdir is atomic. The loop and the desk both edit tasks.json.
export async function withLock(ws, fn, { timeoutMs = 15000, staleMs = 60000 } = {}) {
  const lock = paths(ws).lock;
  mkdirSync(dirname(lock), { recursive: true });
  const start = Date.now();
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        if (Date.now() - statSync(lock).mtimeMs > staleMs) {
          rmSync(lock, { recursive: true, force: true });
          continue;
        }
      } catch {}
      if (Date.now() - start > timeoutMs) throw new Error('tasks.json is locked by another loop-kit process');
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  try {
    return await fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

export function readTasks(ws) {
  return readJson(paths(ws).tasks);
}

// Locked read-modify-write. Always re-reads, so changes made by the desk meanwhile are kept.
export async function updateTasks(ws, mutate) {
  return withLock(ws, async () => {
    const doc = readTasks(ws);
    await mutate(doc);
    writeJsonAtomic(paths(ws).tasks, doc);
    return doc;
  });
}

export function appendProgress(ws, line) {
  appendFileSync(paths(ws).progress, line.endsWith('\n') ? line : line + '\n');
}

export function appendAnswer(ws, id, text, at) {
  appendFileSync(paths(ws).answers, `\n## ${id} (${at})\n${text.trim()}\n`);
}

export function readText(file, fallback = '') {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return fallback;
  }
}

export function appendJsonl(file, obj) {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify(obj) + '\n');
}
