// What the monitor page shows, built only from files. No LLM involved.
import { openSync, readSync, closeSync, fstatSync, existsSync, readFileSync } from 'node:fs';
import { paths, readTasks, loadProject, readText } from './workspace.mjs';
import { counts } from './tasks.mjs';
import { heartbeat, pidAlive } from './commands.mjs';

export function tailLines(file, n, chunk = 64 * 1024) {
  let fd;
  try {
    fd = openSync(file, 'r');
  } catch {
    return [];
  }
  try {
    const size = fstatSync(fd).size;
    let pos = size;
    let text = '';
    while (pos > 0 && text.split('\n').length <= n + 1) {
      const len = Math.min(chunk, pos);
      pos -= len;
      const buf = Buffer.alloc(len);
      readSync(fd, buf, 0, len, pos);
      text = buf.toString('utf8') + text;
    }
    return text.split('\n').filter(Boolean).slice(-n);
  } finally {
    closeSync(fd);
  }
}

const parse = (lines) =>
  lines
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);

// ---------- PRD progress: tasks grouped under the PRD's own headings ----------
const SKIP_SECTION = /decision|out of scope|non-goals?|appendix|open questions|glossary|references/i;
const norm = (s) => String(s ?? '').toLowerCase().replace(/^[\s#\d.)\-:]+/, '').replace(/[^a-z0-9]+/g, ' ').trim();

export function prdProgress(prdText, tasks) {
  const sections = [];
  let parent = null;
  for (const line of String(prdText ?? '').split('\n')) {
    const m = line.match(/^(#{2,3})\s+(.+?)\s*#*\s*$/);
    if (!m) continue;
    const level = m[1].length, title = m[2].trim();
    if (SKIP_SECTION.test(title)) { if (level === 2) parent = null; continue; }
    const sec = { title, level, key: norm(title), tasks: [], done: 0, total: 0, state: 'unplanned', parent: level === 3 ? parent : null };
    sections.push(sec);
    if (level === 2) parent = sec;
  }
  const other = { title: 'Other', level: 2, key: '', tasks: [], done: 0, total: 0, state: 'unplanned' };
  const find = (ref) => {
    const r = norm(ref);
    if (!r) return null;
    return sections.find((s) => s.key === r) || sections.filter((s) => s.key.includes(r) || r.includes(s.key)).sort((a, b) => b.key.length - a.key.length)[0] || null;
  };
  let aDone = 0, aTotal = 0;
  for (const t of tasks) {
    const sec = find(t.prd_ref) || other;
    sec.tasks.push(t.id);
    sec._st = (sec._st || []).concat(t.status);
    if (t.status === 'skipped') continue;
    sec.total++;
    const n = Math.max(1, (t.acceptance || []).length);
    aTotal += n;
    if (t.status === 'done') { sec.done++; aDone += n; }
  }
  for (const s of [...sections, other]) {
    const st = s._st || [];
    s.state = !s.tasks.length ? 'unplanned' : s.done === s.total ? 'done' : st.includes('blocked') ? 'blocked' : st.includes('needs-human') ? 'asking' : st.includes('doing') ? 'doing' : s.done ? 'partial' : 'todo';
    delete s._st;
  }
  const covered = (s) => s.tasks.length || sections.some((c) => c.parent === s && c.tasks.length);
  const unplanned = sections.filter((s) => (s.level === 2 ? !covered(s) : !s.tasks.length && !(s.parent && s.parent.tasks.length))).map((s) => s.title);
  const out = sections.map(({ parent: p, key, ...rest }) => ({ ...rest, parent: p ? p.title : null }));
  if (other.tasks.length) { const { key, ...o } = other; out.push(o); }
  return { pct: aTotal ? Math.round((aDone / aTotal) * 100) : 0, acceptanceDone: aDone, acceptanceTotal: aTotal, sections: out, unplanned };
}

// answers.md -> { taskId: [{ at, text }], ALL: [...] }
export function answersByTask(md) {
  const out = {};
  for (const part of String(md ?? '').split(/\n(?=## )/)) {
    const m = part.match(/^## (\S+) \(([^)]+)\)\n?([\s\S]*)$/);
    if (!m) continue;
    (out[m[1]] ||= []).push({ at: m[2], text: m[3].trim() });
  }
  return out;
}

export function readUsage(ws) {
  try {
    return JSON.parse(readFileSync(paths(ws).usage, 'utf8'));
  } catch {
    return null;
  }
}

export function buildState(ws, { events = 120 } = {}) {
  const p = paths(ws);
  const cfg = loadProject(ws);
  const doc = readTasks(ws);
  const hb = heartbeat(ws);
  const ev = parse(tailLines(p.events, events));
  const loop = hb ? { ...hb, alive: pidAlive(hb.pid) } : { alive: false, state: 'not started' };
  return {
    run: cfg.run,
    branch: cfg.branchName,
    repos: Object.keys(cfg.repos),
    counts: counts(doc),
    spentUsd: doc.spentUsd ?? 0,
    tokens: doc.tokens ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    paused: existsSync(paths(ws).pause),
    usage: readUsage(ws),
    prd: prdProgress(readText(paths(ws).prd), doc.tasks),
    answers: answersByTask(readText(paths(ws).answers)),
    budget: cfg.budget,
    tasks: doc.tasks.map(({ id, repo, title, status, attempts, question, blockedReason, spentUsd, commit, depends_on, acceptance, verify, notes, details, summary, paused, tokens, tokensByRole, failedAt, prd_ref }) => ({
      prd_ref: prd_ref ?? null,
      failedAt: failedAt ?? null,
      paused: !!paused,
      tokens: tokens ?? null,
      tokensByRole: tokensByRole ?? null,
      acceptance: acceptance ?? [],
      verify: verify ?? cfg.repos[repo]?.check ?? null,
      notes: (notes ?? '').slice(-1500),
      details: (details ?? '').slice(0, 1000),
      summary: summary ?? '',
      id,
      repo,
      title,
      status,
      attempts: attempts ?? 0,
      question,
      blockedReason,
      spentUsd: spentUsd ?? 0,
      commit,
      depends_on: depends_on ?? [],
    })),
    waitingOnYou: doc.tasks.filter((t) => t.status === 'needs-human').map((t) => ({ id: t.id, title: t.title, question: t.question })),
    loop,
    events: ev,
    lastEventAt: ev.at(-1)?.at ?? null,
    checks: parse(tailLines(p.checks, 40)),
    notifications: parse(tailLines(p.notifications, 15)),
    serverTime: new Date().toISOString(),
  };
}

// Returns 'died' | 'stalled' | null. Alerts are de-duplicated by the caller.
export function watchdog(state, { now = Date.now(), stallMin = 10 } = {}) {
  const { loop } = state;
  const active = ['running', 'waiting', 'pending', 'paused'].includes(loop.state);
  if (active && !loop.alive) return 'died';
  if (loop.state === 'running' && loop.alive) {
    const last = Math.max(Date.parse(state.lastEventAt ?? 0) || 0, Date.parse(loop.startedAt ?? 0) || 0);
    if (last && now - last > stallMin * 60_000) return 'stalled';
  }
  return null;
}

// The monitor outlives the loop so you can still look after it ends, then exits so
// finished runs don't leave servers behind.
export function monitorShouldExit(state, { now = Date.now(), idleMin = 30 } = {}) {
  const { loop } = state;
  if (loop.alive && ['running', 'waiting', 'pending', 'paused'].includes(loop.state)) return false;
  const since = Date.parse(loop.beatAt ?? 0) || 0;
  return since > 0 && now - since > idleMin * 60_000;
}
