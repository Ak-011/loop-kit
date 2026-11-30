// Small state edits used by the CLI and the phone desk. All go through the tasks.json lock.
import { writeFileSync, existsSync, mkdirSync, rmSync, appendFileSync } from 'node:fs';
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

// Put a task (and the unfinished tasks it waits for) at the front of the queue.
export async function prioritizeTask(ws, id) {
  const waitsFor = [];
  await updateTasks(ws, (doc) => {
    const t = find(doc, id);
    if (t.status === 'done' || t.status === 'skipped') throw new Error(`${id} is already ${t.status}`);
    if (t.status === 'blocked') { t.status = 'todo'; t.attempts = 0; delete t.blockedReason; }
    delete t.paused;
    const byId = new Map(doc.tasks.map((x) => [x.id, x]));
    const chain = [];
    const add = (x, seen = new Set()) => {
      if (seen.has(x.id)) return;
      seen.add(x.id);
      for (const d of x.depends_on ?? []) { const dep = byId.get(d); if (dep && !['done', 'skipped'].includes(dep.status)) add(dep, seen); }
      if (!chain.includes(x)) chain.push(x);
    };
    add(t);
    const rest = doc.tasks.filter((x) => !chain.includes(x));
    const at = rest.findIndex((x) => !['done', 'skipped'].includes(x.status));
    doc.tasks = at === -1 ? [...rest, ...chain] : [...rest.slice(0, at), ...chain, ...rest.slice(at)];
    t.prioritizedAt = now();
    for (const x of chain) {
      if (x === t) continue;
      delete x.paused; // the human wants this done next, so what it needs runs too
      if (x.status === 'blocked') waitsFor.push({ id: x.id, why: 'blocked' });
      if (x.status === 'needs-human') waitsFor.push({ id: x.id, why: 'asking you' });
    }
  });
  return { waitsFor };
}

// Reorder: put a task right before another (or at the end when before is null).
export async function moveTask(ws, id, beforeId) {
  await updateTasks(ws, (doc) => {
    const t = find(doc, id);
    if (beforeId) find(doc, beforeId);
    const rest = doc.tasks.filter((x) => x !== t);
    const at = beforeId ? rest.findIndex((x) => x.id === beforeId) : rest.length;
    doc.tasks = [...rest.slice(0, at), t, ...rest.slice(at)];
  });
}

// Stop the agent working on this task now; the attempt is given back. Optionally keep it paused.
export async function preemptTask(ws, id, { pause = false } = {}) {
  if (pause) await pauseTask(ws, id);
  mkdirSync(paths(ws).state, { recursive: true });
  appendFileSync(paths(ws).preempt, `${id}\n`); // one id per line: in parallel mode two can be stopped at once
}

// "Run this now": it goes to the front of the queue; with `replace`, that running task is
// stopped (not paused) so this one takes its slot. The stopped one keeps its work and runs again later.
export async function runNow(ws, id, { replace } = {}) {
  const r = await prioritizeTask(ws, id);
  if (replace && replace !== id) await preemptTask(ws, replace);
  return r;
}

export function approve(ws) {
  mkdirSync(paths(ws).state, { recursive: true });
  writeFileSync(paths(ws).approve, now());
}

// Is this task being worked on right now (the single task, or one of the parallel workers)?
export function isRunning(hb, id) {
  return !!hb && pidAlive(hb.pid) && ['running', 'paused'].includes(hb.state) && (hb.workers?.length ? hb.workers.some((w) => w.task === id) : hb.task === id);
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
  const now = hb?.workers?.length ? hb.workers.map((w) => `${w.task} (${w.stage ?? w.role ?? 'starting'})`).join(', ') : hb?.task ? `${hb.task} (${hb.role})` : '';
  const loopLine = alive ? `loop: ${hb.state}${now ? ` ${now}` : ''}, round ${hb.round}${holdNote}` : `loop: not running${hb ? ` (last: ${hb.state})` : ''}`;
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
