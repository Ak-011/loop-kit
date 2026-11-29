import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { paths, readText } from './workspace.mjs';

const PROMPTS = join(dirname(fileURLToPath(import.meta.url)), '..', 'prompts');

function fill(name, vars) {
  const template = readFileSync(join(PROMPTS, name), 'utf8');
  return template.replace(/\{\{(\w+)\}\}/g, (_, k) => (k in vars ? String(vars[k]) : `{{${k}}}`));
}

const METHOD_HINT = {
  pstack: 'This repo works with pstack. Follow the repo CLAUDE.md / AGENTS.md and the pstack playbook it names.',
  superpowers: 'Use the superpowers test-driven-development skill: failing test first, watch it fail, then the code.',
  none: 'Follow the repo CLAUDE.md / AGENTS.md if there is one. Work test-first.',
};

function answersFor(ws, id) {
  const all = readText(paths(ws).answers);
  const parts = all.split(/\n(?=## )/).filter((s) => s.startsWith(`## ${id} `) || s.startsWith('## ALL '));
  return parts.join('\n').trim() || '(none)';
}

export function implementPrompt({ ws, cfg, task, repoName, resultPath }) {
  const repo = cfg.repos[repoName];
  return fill('implement.md', {
    TASK_ID: task.id,
    TASK_JSON: JSON.stringify(
      { id: task.id, title: task.title, repo: repoName, acceptance: task.acceptance, verify: task.verify ?? repo.check, details: task.details ?? '' },
      null,
      2,
    ),
    REPO: repoName,
    REPO_PATH: repo.path,
    METHOD: METHOD_HINT[repo.method] ?? METHOD_HINT.none,
    CHECK: repo.check,
    PRD_PATH: paths(ws).prd,
    PROGRESS: readText(paths(ws).progress, '(nothing yet)').slice(-6000),
    ANSWERS: answersFor(ws, task.id),
    NOTES: task.notes?.trim() || '(first attempt)',
    RESULT_PATH: resultPath,
  });
}

export function reviewPrompt({ ws, cfg, task, repoName, diff, resultPath }) {
  return fill('review.md', {
    TASK_JSON: JSON.stringify({ id: task.id, title: task.title, acceptance: task.acceptance, details: task.details ?? '' }, null, 2),
    REPO: repoName,
    PRD_PATH: paths(ws).prd,
    ANSWERS: answersFor(ws, task.id),
    DIFF: diff || '(no changes)',
    RESULT_PATH: resultPath,
  });
}
