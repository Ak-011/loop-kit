// The task file is the loop's whole memory of what is left to do.
// Shape: { prd, run, tasks: [{ id, repo, title, acceptance[], depends_on[], verify?, status, attempts, notes }] }

export const STATUSES = ['todo', 'doing', 'done', 'blocked', 'needs-human', 'skipped'];
const FINISHED = new Set(['done', 'skipped']);

export function validateTasks(doc, repoNames) {
  const errors = [];
  if (!doc || !Array.isArray(doc.tasks)) return ['tasks.json needs a "tasks" array'];
  const ids = new Set();
  for (const task of doc.tasks) {
    const id = task?.id;
    if (typeof id !== 'string' || !id) {
      errors.push('a task has no id');
      continue;
    }
    if (ids.has(id)) errors.push(`duplicate id ${id}`);
    ids.add(id);
    if (!task.title) errors.push(`${id} has no title`);
    if (!repoNames.includes(task.repo)) errors.push(`${id} uses unknown repo ${task.repo}`);
    if (!STATUSES.includes(task.status)) errors.push(`${id} has invalid status ${task.status}`);
    if (!Array.isArray(task.acceptance) || task.acceptance.length === 0) errors.push(`${id} has no acceptance criteria`);
    if (task.depends_on !== undefined && !Array.isArray(task.depends_on)) errors.push(`${id} depends_on must be an array`);
  }
  for (const task of doc.tasks) {
    for (const dep of task.depends_on ?? []) {
      if (!ids.has(dep)) errors.push(`${task.id} depends on unknown task ${dep}`);
    }
  }
  const cycle = findCycle(doc.tasks);
  if (cycle) errors.push(`dependency cycle: ${cycle.join(' -> ')}`);
  return errors;
}

function findCycle(tasks) {
  const deps = new Map(tasks.map((t) => [t.id, t.depends_on ?? []]));
  const state = new Map(); // 1 = visiting, 2 = done
  const stack = [];
  const visit = (id) => {
    if (state.get(id) === 2 || !deps.has(id)) return null;
    if (state.get(id) === 1) return [...stack.slice(stack.indexOf(id)), id];
    state.set(id, 1);
    stack.push(id);
    for (const dep of deps.get(id)) {
      const found = visit(dep);
      if (found) return found;
    }
    stack.pop();
    state.set(id, 2);
    return null;
  };
  for (const id of deps.keys()) {
    const found = visit(id);
    if (found) return found;
  }
  return null;
}

// `busy` holds ids already being worked on (parallel mode), so two workers never take the same task.
export function pickNext(doc, busy = new Set()) {
  const byId = new Map(doc.tasks.map((t) => [t.id, t]));
  return (
    doc.tasks.find(
      (t) => t.status === 'todo' && !t.paused && !busy.has(t.id) && (t.depends_on ?? []).every((dep) => FINISHED.has(byId.get(dep)?.status)),
    ) ?? null
  );
}

// 'done': nothing left. 'runnable': pickNext has work. 'waiting': only blocked / needs-human / unmet deps remain.
export function exitState(doc) {
  if (doc.tasks.every((t) => FINISHED.has(t.status))) return 'done';
  return pickNext(doc) ? 'runnable' : 'waiting';
}

export function counts(doc) {
  const out = { total: doc.tasks.length };
  for (const s of STATUSES) out[s] = 0;
  out.paused = 0;
  for (const t of doc.tasks) {
    out[t.status] = (out[t.status] ?? 0) + 1;
    if (t.paused && !FINISHED.has(t.status)) out.paused++;
  }
  return out;
}

// A crash or kill can leave a task in "doing"; put it back so it runs again.
export function recoverDoing(doc) {
  let n = 0;
  for (const t of doc.tasks) {
    if (t.status === 'doing') {
      t.status = 'todo';
      n++;
    }
  }
  return n;
}
