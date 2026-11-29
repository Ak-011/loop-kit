import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

export function tempDir(prefix = 'loopkit-') {
  return mkdtempSync(join(process.env.LOOP_KIT_TEST_TMP || tmpdir(), prefix));
}

export function gitRepo() {
  const dir = tempDir('repo-');
  const git = (...a) => execFileSync('git', a, { cwd: dir, stdio: 'pipe' }).toString().trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'loop@test.local');
  git('config', 'user.name', 'loop test');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(join(dir, 'README.md'), 'demo\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'init');
  return { dir, git };
}

// A workspace with one repo "app" and the given tasks.
export function workspace(tasks, configExtra = {}) {
  const ws = tempDir('ws-');
  const repo = gitRepo();
  writeFileSync(
    join(ws, 'loop.config.json'),
    JSON.stringify({ run: 'demo', repos: { app: { path: repo.dir, check: 'true', method: 'none' } }, ...configExtra }, null, 2),
  );
  writeFileSync(join(ws, 'tasks.json'), JSON.stringify({ prd: 'prd.md', tasks }, null, 2));
  writeFileSync(join(ws, 'prd.md'), '# demo prd\n');
  mkdirSync(join(ws, '.loop'), { recursive: true });
  return { ws, repo };
}

export const task = (id, extra = {}) => ({
  id,
  repo: 'app',
  title: `make ${id}`,
  acceptance: [`${id}.txt exists`],
  depends_on: [],
  verify: `test -f ${id}.txt`,
  status: 'todo',
  attempts: 0,
  notes: '',
  ...extra,
});
