// Replies from the phone: reads what the person types in the ntfy app (same topic as the
// notifications), runs it as a loop-kit command and answers on the same topic.
// The topic name is the secret, exactly as for the notifications.
import { mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { paths, readTasks, readJson, writeJsonAtomic, appendJsonl } from './workspace.mjs';
import { answerTask, addTaskHint, addNote, skipTask, retryTask, requestStop, pauseLoop, resumeLoop, pauseTask, resumeTask, prioritizeTask, approve, heartbeat, pidAlive, statusText, runNow, isRunning } from './commands.mjs';
import { send } from './notify.mjs';
import { buildState } from './monitor-state.mjs';
import { askSmall } from './agent.mjs';

export const HELP = [
  'Reply with:',
  '<ID> <answer>  answer a question (or a hint for that task)',
  'status',
  'go / stop',
  'pause / resume [ID]',
  'retry <ID> · skip <ID> · next <ID>',
  'now <ID> [instead of <ID>]  run it in a free slot or in place of one',
  'note <text>  for every task',
].join('\n');

const YES = /^(go|approve|start|start now|haan|han|ha|yes|ok|okay|theek hai|thik hai|thik h|chalo)$/i;

// Turn a message into a command. `doc` is tasks.json, `hb` the loop heartbeat.
export function parseCommand(text, doc, hb) {
  const t = String(text ?? '').trim();
  if (!t) return null;
  const ids = new Map(doc.tasks.map((x) => [x.id.toUpperCase(), x]));
  const id = (s) => ids.get(String(s ?? '').toUpperCase())?.id;
  const asking = doc.tasks.filter((x) => x.status === 'needs-human');
  let m;
  if (/^triggered$/i.test(t)) return null; // what ntfy sends for an empty message
  if (/^(status|\?|update|kya hal|kya chal raha|kitna hua)\b/i.test(t)) return { cmd: 'status' };
  if (/^(help|commands)$/i.test(t)) return { cmd: 'help' };
  if (YES.test(t) && (hb?.state === 'pending' || !asking.length)) return { cmd: 'approve' };
  if (/^(stop|ruk|ruko|rok do)$/i.test(t)) return { cmd: 'stop' };
  if ((m = t.match(/^(pause|resume)(?:\s+(\S+))?$/i))) {
    const verb = m[1].toLowerCase();
    if (!m[2]) return { cmd: verb };
    return id(m[2]) ? { cmd: `${verb}-task`, id: id(m[2]) } : { error: `No task ${m[2]}.` };
  }
  if ((m = t.match(/^(retry|skip|next)\s+(\S+)(?:\s+([\s\S]+))?$/i))) {
    return id(m[2]) ? { cmd: m[1].toLowerCase(), id: id(m[2]), text: m[3]?.trim() ?? '' } : { error: `No task ${m[2]}.` };
  }
  if ((m = t.match(/^(?:now|run now|run)\s+(\S+)(?:\s+(?:instead of|in place of|replace|for)\s+(\S+))?$/i))) {
    if (!id(m[1])) return { error: `No task ${m[1]}.` };
    if (m[2] && !id(m[2])) return { error: `No task ${m[2]}.` };
    return { cmd: 'now', id: id(m[1]), replace: m[2] ? id(m[2]) : null };
  }
  if ((m = t.match(/^note[:\s]+([\s\S]+)$/i))) return { cmd: 'note', text: m[1].trim() };
  if ((m = t.match(/^([A-Za-z][\w]*-\d+)\s*[:,\-–]?\s+([\s\S]+)$/)) && id(m[1])) {
    const task = ids.get(m[1].toUpperCase());
    return task.status === 'needs-human' ? { cmd: 'answer', id: task.id, text: m[2].trim() } : { cmd: 'hint', id: task.id, text: m[2].trim() };
  }
  // one open question: anything else is its answer
  if (asking.length === 1) return { cmd: 'answer', id: asking[0].id, text: t };
  if (asking.length > 1) return { error: `${asking.length} questions are open (${asking.map((x) => x.id).join(', ')}). Start your reply with the task id, e.g. "${asking[0].id} yes".` };
  if (/percent|%|progress|kitna|kitne|kaha tak|kahan tak|kab tak|how far|how much/i.test(t)) return { cmd: 'status' };
  return { cmd: 'ask', text: t };
}

// Run a parsed command; returns the reply text.
export async function runCommand(ws, c) {
  if (!c) return null;
  if (c.error) return c.error;
  switch (c.cmd) {
    case 'status': return progressText(ws);
    case 'ask': return askLoop(ws, c.text);
    case 'help': return HELP;
    case 'approve': {
      const hb = heartbeat(ws);
      if (hb?.state !== 'pending') return 'The loop is already running.';
      approve(ws);
      return 'OK, starting now.';
    }
    case 'stop': requestStop(ws); return 'Stopping after the current step.';
    case 'pause': pauseLoop(ws); return 'Paused after the current step. Send "resume" to carry on.';
    case 'resume': resumeLoop(ws); return 'Resumed.';
    case 'pause-task': await pauseTask(ws, c.id); return `${c.id} paused; the loop works around it.`;
    case 'resume-task': await resumeTask(ws, c.id); return `${c.id} is back in the queue.`;
    case 'retry': await retryTask(ws, c.id); return `${c.id} gets fresh tries.`;
    case 'skip': await skipTask(ws, c.id, c.text || 'skipped from the phone'); return `${c.id} skipped.`;
    case 'next': {
      const { waitsFor } = await prioritizeTask(ws, c.id);
      return `${c.id} is next.${waitsFor.length ? ` It still needs ${waitsFor.map((w) => `${w.id} (${w.why})`).join(', ')}.` : ''}`;
    }
    case 'now': {
      const hb = heartbeat(ws), busy = hb?.workers?.map((w) => w.task) ?? (hb?.task ? [hb.task] : []);
      if (c.replace && !isRunning(hb, c.replace)) return `${c.replace} is not running right now.`;
      if (!c.replace && busy.length >= (hb?.maxParallel ?? 1) && isRunning(hb, busy[0])) {
        await prioritizeTask(ws, c.id);
        return `${c.id} is first in line. Every slot is busy (${busy.join(', ')}); send "now ${c.id} instead of ${busy[0]}" to start it right away.`;
      }
      const { waitsFor } = await runNow(ws, c.id, { replace: c.replace });
      if (waitsFor.length) return `${c.id} is first in line but still needs ${waitsFor.map((w) => `${w.id} (${w.why})`).join(', ')}.`;
      return c.replace ? `Stopping ${c.replace}; ${c.id} starts in its place. ${c.replace} keeps its work and runs again later.` : `${c.id} starts as soon as a slot is free.`;
    }
    case 'note': await addNote(ws, c.text); return 'Noted; every next worker reads it.';
    case 'answer': await answerTask(ws, c.id, c.text); return `Got it. ${c.id} goes back in the queue with your answer.`;
    case 'hint': await addTaskHint(ws, c.id, c.text); return `Saved as a hint for ${c.id}; its next worker reads it.`;
    default: return HELP;
  }
}

// The progress line first (what people ask most), then the plain status.
export function progressText(ws) {
  let head = '';
  try {
    const st = buildState(ws), done = st.tasks.filter((x) => x.status === 'done').length, total = st.tasks.length;
    head = `${total ? Math.round((done / total) * 100) : 0}% of tasks done (${done}/${total})` + (st.prd?.acceptanceTotal ? ` · PRD ${st.prd.pct}% (${st.prd.acceptanceDone}/${st.prd.acceptanceTotal} points)` : '') + '\n\n';
  } catch {}
  return (head + statusText(ws)).slice(0, 1000);
}

// Plain-language messages: a small model reads the run's status and either answers or picks a command.
// It may not skip or stop on its own; for those it tells the person what to send.
const SAFE = new Set(['status', 'pause', 'resume', 'pause-task', 'resume-task', 'retry', 'next', 'now', 'note', 'answer', 'hint', 'approve']);
export async function askLoop(ws, text, { ask = askSmall } = {}) {
  const prompt = `You answer messages a person sends from their phone about an autonomous coding loop. Reply in their language (Hinglish is fine), in at most 3 short lines.

Current state of the run:
${progressText(ws)}

Commands you may run for them: status, pause, resume, pause-task <ID>, resume-task <ID>, retry <ID>, next <ID>, now <ID> (start it in a free slot), note <text>, answer <ID> <text>, hint <ID> <text>, approve.
Never run skip or stop yourself; if they want that, tell them to send "skip <ID>" or "stop".

Their message: ${JSON.stringify(text)}

Answer with JSON only, no code fence: {"reply": "<your short answer>", "command": null} or {"reply": "<what you are doing>", "command": {"cmd": "<name>", "id": "<ID or null>", "text": "<text or null>"}}`;
  const out = await ask({ prompt, system: 'You answer phone messages about a coding loop. Output JSON only, exactly in the shape asked.' });
  if (!out) return `Didn't get that.\n${HELP}`;
  let j;
  try { j = JSON.parse(out.replace(/^```(?:json)?\s*|\s*```$/g, '').trim()); } catch { return out.slice(0, 600); }
  const c = j.command;
  if (!c?.cmd) return String(j.reply ?? '').slice(0, 600) || HELP;
  if (!SAFE.has(c.cmd)) return `${j.reply ?? ''}\nSend "${c.cmd} ${c.id ?? ''}" yourself to do that.`.trim();
  const doc = readTasks(ws), id = doc.tasks.find((x) => x.id.toUpperCase() === String(c.id ?? '').toUpperCase())?.id;
  if (/-task$|^(retry|next|now|answer|hint)$/.test(c.cmd) && !id) return j.reply || HELP;
  const done = await runCommand(ws, { cmd: c.cmd, id, text: c.text ?? '' });
  return `${j.reply ?? ''}\n${done ?? ''}`.trim().slice(0, 900);
}

// Our own notifications and replies come back on the same topic: never treat them as commands.
export const fromLoop = (msg, run) => (msg.tags ?? []).includes('loopkit') || String(msg.title ?? '').startsWith(`[${run}]`);

function takeLock(ws) {
  const dir = join(paths(ws).state, 'inbox.lock');
  try {
    mkdirSync(dir);
  } catch {
    let pid = 0;
    try { pid = Number(readFileSync(join(dir, 'pid'), 'utf8')); } catch {}
    if (pid && pidAlive(pid)) return null;
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dir);
  }
  writeFileSync(join(dir, 'pid'), String(process.pid));
  return () => rmSync(dir, { recursive: true, force: true });
}

// Polls ntfy for new messages. Returns stop(), or null when another inbox already runs or ntfy isn't set up.
export function startInbox({ ws, cfg, user, fetchFn = globalThis.fetch, intervalMs = 10_000, log = () => {}, exitWhenIdle = false, idleMin = 30, onExit = () => {} }) {
  const n = user?.notify;
  if (n?.channel !== 'ntfy' || !n.ntfyTopic) return null;
  const release = takeLock(ws);
  if (!release) return null;
  const server = (n.ntfyServer || 'https://ntfy.sh').replace(/\/$/, '');
  const file = join(paths(ws).state, 'inbox.json');
  let since;
  try { since = readJson(file).since; } catch {}
  since ||= String(Math.floor(Date.now() / 1000));
  let busy = false, stopped = false, deadSince = 0;
  const reply = async (body) => {
    const fullTitle = `[${cfg.run}] reply`;
    let error = null;
    try { await send({ ...n, alsoMac: false }, { kind: 'reply', fullTitle, body, fetchFn }); } catch (e) { error = e.message; }
    appendJsonl(paths(ws).notifications, { at: new Date().toISOString(), kind: 'reply', title: fullTitle, message: body, channel: 'ntfy', sent: !error, error });
  };
  const tick = async () => {
    if (busy || stopped) return;
    busy = true;
    try {
      const res = await fetchFn(`${server}/${encodeURIComponent(n.ntfyTopic)}/json?poll=1&since=${encodeURIComponent(since)}`);
      if (!res.ok) throw new Error(`ntfy answered ${res.status}`);
      const msgs = (await res.text()).split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((m) => m?.event === 'message');
      for (const msg of msgs) {
        since = msg.id;
        writeJsonAtomic(file, { since });
        if (fromLoop(msg, cfg.run)) continue;
        log(`phone: ${msg.message}`);
        let text;
        try {
          text = await runCommand(ws, parseCommand(msg.message, readTasks(ws), heartbeat(ws)));
        } catch (e) {
          text = `Couldn't do that: ${e.message}`;
        }
        if (text) await reply(text);
      }
    } catch (e) {
      log(`inbox: ${e.message}`);
    } finally {
      busy = false;
    }
    if (exitWhenIdle) {
      const hb = heartbeat(ws);
      const alive = hb && pidAlive(hb.pid) && !['finished', 'stopped'].includes(hb.state);
      deadSince = alive ? 0 : deadSince || Date.now();
      if (deadSince && Date.now() - deadSince > idleMin * 60_000) { stop(); onExit(); }
    }
  };
  const timer = setInterval(tick, intervalMs);
  tick();
  function stop() {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    release();
  }
  return stop;
}
