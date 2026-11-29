// Small state edits used by the CLI and the phone desk. All go through the tasks.json lock.
import { writeFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { paths, updateTasks, readTasks, appendAnswer, readJson, writeJsonAtomic } from './workspace.mjs';
import { counts } from './tasks.mjs';

const find = (doc, id) => {
  const t = doc.tasks.find((x) => x.id === id);
  if (!t) throw new Error(`no task ${id}`);
  return t;
};
const now = () => new Date().toISOString();

export async function answerTask(ws, id, text) {
  if (!text?.trim()) throw new Error('the answer is empty');
  await updateTasks(ws, (doc) => {
    const t = find(doc, id);
    if (t.status !== 'needs-human') throw new Error(`${id} is ${t.status}, not waiting for an answer`);
    appendAnswer(ws, id, `Q: ${t.question ?? ''}\nA: ${text}`, now());
    t.status = 'todo';
    t.answered = true;
    t.notes = `${t.notes ?? ''}\n[answered] ${text.slice(0, 300)}`.trim();
    delete t.question;
  });
}

// A hint for one task: the next worker on that task reads it (answers.md, "## <ID>").
export async function addTaskHint(ws, id, text) {
  if (!text?.trim()) throw new Error('the hint is empty');
  await updateTasks(ws, (doc) => {
    const t = find(doc, id);
    appendAnswer(ws, id, text, now());
    t.notes = `${t.notes ?? ''}\n[hint] ${text.slice(0, 300)}`.trim();
  });
}

export async function addNote(ws, text) {
  appendAnswer(ws, 'ALL', text, now());
}

export async function skipTask(ws, id, reason = '') {
  await updateTasks(ws, (doc) => {
    const t = find(doc, id);
    t.status = 'skipped';
    t.notes = `${t.notes ?? ''}\n[skipped] ${reason}`.trim();
  });
}

export async function retryTask(ws, id) {
  await updateTasks(ws, (doc) => {
    const t = find(doc, id);
    t.status = 'todo';
    t.attempts = 0;
    delete t.blockedReason;
    t.notes = `${t.notes ?? ''}\n[retry requested]`.trim();
  });
}

export function requestStop(ws) {
  mkdirSync(paths(ws).state, { recursive: true });
  writeFileSync(paths(ws).stop, now());
}

export function pauseLoop(ws) {
  mkdirSync(paths(ws).state, { recursive: true });
  writeFileSync(paths(ws).pause, now());
}

export function resumeLoop(ws) {
  rmSync(paths(ws).pause, { force: true });
}

export async function pauseTask(ws, id) {
  await updateTasks(ws, (doc) => {
    const t = find(doc, id);
    if (t.status === 'done' || t.status === 'skipped') throw new Error(`${id} is already ${t.status}`);
    t.paused = true;
  });
}

export async function resumeTask(ws, id) {
  await updateTasks(ws, (doc) => {
    delete find(doc, id).paused;
  });
}

export function approve(ws) {
  mkdirSync(paths(ws).state, { recursive: true });
  writeFileSync(paths(ws).approve, now());
}

export function heartbeat(ws) {
  try {
    return readJson(paths(ws).heartbeat);
  } catch {
    return null;
  }
}

export function pidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

export function statusText(ws) {
  const doc = readTasks(ws);
  const c = counts(doc);
  const hb = heartbeat(ws);
  const alive = hb && pidAlive(hb.pid) && !['finished', 'stopped'].includes(hb.state);
  const holdNote = alive && hb.state === 'pending' && hb.holdUntil ? ` (plan on hold, starts ${new Date(hb.holdUntil).toLocaleTimeString([], { hour12: false })} unless stopped; \`loop-kit approve\` starts now)` : '';
  const loopLine = alive ? `loop: ${hb.state}${hb.task ? ` ${hb.task} (${hb.role})` : ''}, round ${hb.round}${holdNote}` : `loop: not running${hb ? ` (last: ${hb.state})` : ''}`;
  const lines = [`${c.done}/${c.total} done · $${(doc.spentUsd ?? 0).toFixed(2)} spent · ${loopLine}`];
  const group = (status, label, fmt) => {
    const ts = doc.tasks.filter((t) => t.status === status);
    if (ts.length) lines.push('', label, ...ts.map((t) => '  ' + fmt(t)));
  };
  group('needs-human', 'WAITING ON YOU', (t) => `${t.id}: ${t.question}`);
  group('blocked', 'BLOCKED', (t) => `${t.id} — ${t.blockedReason ?? 'see notes'}`);
  group('doing', 'DOING', (t) => `${t.id} — ${t.title} (attempt ${t.attempts})`);
  group('todo', 'TO DO', (t) => `${t.id} — ${t.title}${t.paused ? ' (paused)' : ''}${t.attempts ? ` (failed ${t.attempts}x)` : ''}`);
  return lines.join('\n');
}

export function initWorkspace(dir, { run }) {
  if (existsSync(join(dir, 'loop.config.json'))) throw new Error(`${dir} is already a loop-kit workspace`);
  mkdirSync(dir, { recursive: true });
  writeJsonAtomic(join(dir, 'loop.config.json'), {
    run,
    repos: {
      app: { path: '../my-app', check: 'npm test', method: 'none' },
    },
    budget: { perTaskUsd: 3, perRunUsd: 50 },
    maxAttempts: 3,
    commitMessage: '[Feature]: {id} {title}',
  });
  writeJsonAtomic(join(dir, 'tasks.json'), {
    prd: 'prd.md',
    tasks: [
      {
        id: 'EXAMPLE',
        repo: 'app',
        title: 'Example task: replace this file with /loop-kit:plan',
        acceptance: ['describe one testable outcome per line'],
        depends_on: [],
        verify: 'npm test',
        status: 'skipped',
        attempts: 0,
        notes: '',
      },
    ],
  });
  writeFileSync(join(dir, 'prd.md'), '# PRD\n\nPaste or write the PRD here.\n');
  writeFileSync(join(dir, 'progress.md'), '# What the loop learned\n\n');
  writeFileSync(join(dir, 'answers.md'), '# Answers from the human\n');
  writeFileSync(join(dir, '.gitignore'), '.loop/\n');
}
