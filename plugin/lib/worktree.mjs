// Parallel tasks each work in their own git worktree under .loop/worktrees, never in the
// person's checkout. A finished task's commit is cherry-picked onto the loop branch, one at a time.
import { existsSync, mkdirSync, rmSync, symlinkSync, readdirSync, readFileSync, appendFileSync, writeFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { paths } from './workspace.mjs';
import { git, gitOk } from './exec.mjs';

export const wtPath = (ws, repoName, id) => join(paths(ws).state, 'worktrees', repoName, id);

// What a worktree borrows from the main checkout instead of installing again.
export function linkNames(repo) {
  const names = new Set(repo.worktreeLinks ?? ['node_modules']);
  try {
    for (const f of readdirSync(repo.path)) if (/^\.env(\..+)?$/.test(f) && !gitOk(repo.path, 'ls-files', '--error-unmatch', f)) names.add(f);
  } catch {}
  return [...names];
}

// A symlinked folder does not match a "node_modules/" ignore rule, so exclude the links by name too.
function excludeLinks(mainDir, names) {
  const common = resolve(mainDir, git(mainDir, 'rev-parse', '--git-common-dir'));
  const file = join(common, 'info', 'exclude');
  let text = '';
  try { text = readFileSync(file, 'utf8'); } catch {}
  const missing = names.map((n) => `/${n}`).filter((l) => !text.split('\n').includes(l));
  if (!missing.length) return;
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `${text && !text.endsWith('\n') ? '\n' : ''}# loop-kit worktree links\n${missing.join('\n')}\n`);
}

// Reuses the task's worktree when it is still there (a retry or a stopped task carries on).
export async function ensureWorktree({ ws, cfg, repoName, id, runShell }) {
  const repo = cfg.repos[repoName], dir = wtPath(ws, repoName, id);
  if (existsSync(join(dir, '.git')) && gitOk(dir, 'rev-parse', '--git-dir')) return dir;
  rmSync(dir, { recursive: true, force: true });
  gitOk(repo.path, 'worktree', 'prune');
  mkdirSync(dirname(dir), { recursive: true });
  git(repo.path, 'worktree', 'add', '-q', '--detach', dir, cfg.branchName);
  const names = linkNames(repo);
  excludeLinks(repo.path, names);
  for (const n of names) {
    const src = join(repo.path, n), dst = join(dir, n);
    if (existsSync(src) && !existsSync(dst)) symlinkSync(src, dst);
  }
  if (repo.worktreeSetup) {
    const r = await runShell(repo.worktreeSetup, { cwd: dir, timeoutMs: 20 * 60_000, task: id });
    if (r.code !== 0) {
      removeWorktree(repo, dir);
      throw new Error(`worktree setup failed (${repo.worktreeSetup}, exit ${r.code})`);
    }
  }
  return dir;
}

export function removeWorktree(repo, dir) {
  if (!gitOk(repo.path, 'worktree', 'remove', '--force', dir)) rmSync(dir, { recursive: true, force: true });
  gitOk(repo.path, 'worktree', 'prune');
}

// Where the worktree left the loop branch: its own commits (if any) sit on top of this.
export const forkPoint = (dir, branch) => {
  try { return git(dir, 'merge-base', 'HEAD', branch); } catch { return git(dir, 'rev-parse', 'HEAD'); }
};

// Keep what a parked or blocked task had written (committed or not), then drop its worktree.
export function shelveWorktree(ws, repo, dir, id, label, branch) {
  try {
    git(dir, 'add', '-A');
    for (const n of linkNames(repo)) gitOk(dir, 'reset', '-q', '--', n);
    const patch = git(dir, 'diff', '--cached', '--binary', forkPoint(dir, branch));
    if (patch) {
      mkdirSync(paths(ws).results, { recursive: true });
      writeFileSync(join(paths(ws).results, `${id}-${label}.patch`), patch + '\n');
    }
  } catch {}
  removeWorktree(repo, dir);
}

// Worktrees of tasks that are finished, skipped or gone are no longer needed.
export function cleanupWorktrees(ws, cfg, tasks) {
  const root = join(paths(ws).state, 'worktrees'), status = new Map(tasks.map((t) => [t.id, t.status]));
  for (const [name, repo] of Object.entries(cfg.repos)) {
    let ids = [];
    try { ids = readdirSync(join(root, name)); } catch { continue; }
    for (const id of ids) if (!status.has(id) || ['done', 'skipped'].includes(status.get(id))) removeWorktree(repo, join(root, name, id));
  }
}

// One integration at a time per loop: cherry-picks never race.
export function makeLock() {
  let last = Promise.resolve();
  return (fn) => {
    const run = last.then(fn, fn);
    last = run.catch(() => {});
    return run;
  };
}
