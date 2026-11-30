// Local live monitor: serves the page, pushes state every second over SSE, and runs
// the watchdog that notifies when the loop dies or stalls. Binds to 127.0.0.1 only.
import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildState, watchdog, monitorShouldExit, readUsage } from '../lib/monitor-state.mjs';
import { probeUsage as realProbe } from '../lib/agent.mjs';
import { writeJsonAtomic } from '../lib/workspace.mjs';
import { paths, loadProject, loadUser } from '../lib/workspace.mjs';
import { makeNotifier } from '../lib/notify.mjs';
import { startInbox } from '../lib/inbox.mjs';
import { answerTask, addNote, addTaskHint, skipTask, retryTask, requestStop, approve, heartbeat, pidAlive, pauseLoop, resumeLoop, pauseTask, resumeTask, prioritizeTask, moveTask, preemptTask, runNow, isRunning } from '../lib/commands.mjs';
import { spawn } from 'node:child_process';
import { openSync, mkdirSync } from 'node:fs';

const PAGE = join(dirname(fileURLToPath(import.meta.url)), 'index.html');
const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'loop-kit.mjs');

function signature(ws) {
  const p = paths(ws);
  return [p.tasks, p.events, p.heartbeat, p.checks, p.notifications, p.pause, p.stop, p.usage]
    .map((f) => {
      try {
        const s = statSync(f);
        return `${s.mtimeMs}:${s.size}`;
      } catch {
        return '-';
      }
    })
    .join('|');
}

export function startMonitor(ws, { port, host = '127.0.0.1', log = console.log, exitWhenIdle = true, probeUsage = realProbe, usageCheckMs = 60_000, inbox = false } = {}) {
  const cfg = loadProject(ws);
  const user = loadUser();
  const notify = makeNotifier({ user, cfg, ws });
  // replies typed in the ntfy app run as commands (the monitor lives as long as the run)
  const stopInbox = inbox ? startInbox({ ws, cfg, user, log: (m) => log(`[inbox] ${m}`) }) : null;
  const listenPort = port ?? cfg.monitorPort;
  const clients = new Set();
  // Actions need this token, which only the page we serve can read (same-origin), plus
  // a matching Origin and Host. That stops other websites (CSRF) and DNS rebinding.
  const token = randomBytes(24).toString('hex');
  let allowedHosts = new Set();

  const send = (res, code, body) => {
    res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
  };
  const tokenOk = (t) => typeof t === 'string' && t.length === token.length && timingSafeEqual(Buffer.from(t), Buffer.from(token));

  function handleAction(req, res) {
    const origin = req.headers.origin;
    if (!origin || !allowedHosts.has(origin.replace(/^http:\/\//, '')) || !tokenOk(req.headers['x-loop-token'])) return send(res, 403, { error: 'forbidden' });
    let raw = '';
    req.on('data', (c) => {
      raw += c;
      if (raw.length > 10_000) req.destroy();
    });
    req.on('end', async () => {
      let body;
      try {
        body = JSON.parse(raw || '{}');
      } catch {
        return send(res, 400, { error: 'invalid JSON' });
      }
      const { action, id } = body;
      const text = typeof body.text === 'string' ? body.text.trim() : '';
      if (text.length > 2000) return send(res, 400, { error: 'text is longer than 2000 characters' });
      try {
        switch (action) {
          case 'answer':
            if (!text) return send(res, 400, { error: 'the answer is empty' });
            await answerTask(ws, String(id), text);
            return send(res, 200, { ok: true, message: `${id} answered; the loop picks it up within ${cfg.pollSec}s` });
          case 'note':
            if (!text) return send(res, 400, { error: 'the note is empty' });
            await addNote(ws, text);
            return send(res, 200, { ok: true, message: 'Noted for every future worker' });
          case 'hint':
            await addTaskHint(ws, String(id), text);
            if (body.retry) await retryTask(ws, String(id));
            return send(res, 200, { ok: true, message: body.retry ? `Hint saved; ${id} retries with it` : `Hint saved; the next worker on ${id} reads it` });
          case 'skip':
            await skipTask(ws, String(id), text);
            return send(res, 200, { ok: true, message: `${id} skipped` });
          case 'retry':
            await retryTask(ws, String(id));
            return send(res, 200, { ok: true, message: `${id} queued with fresh attempts` });
          case 'approve': {
            const hb = heartbeat(ws);
            if (!hb || hb.state !== 'pending' || !pidAlive(hb.pid)) return send(res, 409, { error: 'the loop is not holding a plan' });
            approve(ws);
            return send(res, 200, { ok: true, message: 'Starting now' });
          }
          case 'pause':
            pauseLoop(ws);
            return send(res, 200, { ok: true, message: 'Pausing: the loop holds after the current step' });
          case 'resume':
            resumeLoop(ws);
            return send(res, 200, { ok: true, message: 'Resumed' });
          case 'pause-task':
            await pauseTask(ws, String(id));
            return send(res, 200, { ok: true, message: `${id} paused; the loop works around it` });
          case 'resume-task':
            await resumeTask(ws, String(id));
            return send(res, 200, { ok: true, message: `${id} back in the queue` });
          case 'start': {
            const hb = heartbeat(ws);
            if (hb && pidAlive(hb.pid) && ['running', 'waiting', 'pending', 'paused'].includes(hb.state)) return send(res, 409, { error: 'the loop is already running' });
            mkdirSync(paths(ws).state, { recursive: true });
            const log = openSync(join(paths(ws).state, 'start.log'), 'a');
            spawn(process.execPath, [CLI, 'start', '--ws', ws, '--background'], { detached: true, stdio: ['ignore', log, log] }).unref();
            return send(res, 200, { ok: true, message: 'Starting: preflight runs first (repo checks), then the loop. Details in .loop/start.log' });
          }
          case 'prioritize':
            const { waitsFor } = await prioritizeTask(ws, String(id));
            return send(res, 200, { ok: true, message: waitsFor.length ? `${id} is first in line, but it still waits for ${waitsFor.map((w) => `${w.id} (${w.why})`).join(', ')}` : `${id} is next in line` });
          case 'move':
            await moveTask(ws, String(id), body.before ? String(body.before) : null);
            return send(res, 200, { ok: true, message: `${id} moved` });
          case 'run-now': {
            // to the front of the queue; `replace` names a running task to stop so this one takes its slot
            const hb = heartbeat(ws), replace = body.replace ? String(body.replace) : null;
            if (replace && !isRunning(hb, replace)) return send(res, 409, { error: `${replace} is not running right now` });
            const { waitsFor } = await runNow(ws, String(id), { replace });
            if (waitsFor.length) return send(res, 200, { ok: true, message: `${id} is first in line, but it still waits for ${waitsFor.map((w) => `${w.id} (${w.why})`).join(', ')}` });
            return send(res, 200, { ok: true, message: replace ? `Stopping ${replace}; ${id} starts in its place` : `${id} starts as soon as a slot is free` });
          }
          case 'preempt': {
            const hb = heartbeat(ws);
            if (!isRunning(hb, id)) return send(res, 409, { error: `${id} is not running right now` });
            await preemptTask(ws, String(id), { pause: !!body.pause });
            return send(res, 200, { ok: true, message: `Stopping ${id} now; the loop picks the next task` });
          }
          case 'stop':
            requestStop(ws);
            return send(res, 200, { ok: true, message: 'Stop requested; the loop stops before its next step' });
          default:
            return send(res, 400, { error: 'unknown action' });
        }
      } catch (e) {
        return send(res, 400, { error: e.message });
      }
    });
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (!allowedHosts.has(req.headers.host)) {
      res.writeHead(403);
      return res.end('forbidden host');
    }
    if (url.pathname === '/api/action' && req.method === 'POST') return handleAction(req, res);
    if (url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY' });
      return res.end(readFileSync(PAGE, 'utf8').replace('<head>', `<head>\n<meta name="loop-token" content="${token}">`));
    }
    if (url.pathname === '/api/state') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify(safeState(ws)));
    }
    if (url.pathname === '/api/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write(`data: ${JSON.stringify(safeState(ws))}\n\n`);
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });

  let last = '';
  let tick = 0;
  const pump = setInterval(() => {
    tick++;
    const sig = signature(ws);
    // push on change, and at least every 5s so the page clock and "seconds ago" stay honest
    if (sig === last && tick % 5 !== 0) return;
    last = sig;
    const data = `data: ${JSON.stringify(safeState(ws))}\n\n`;
    for (const c of clients) c.write(data);
  }, 1000);

  let alerted = null;
  const dog = setInterval(async () => {
    const s = safeState(ws);
    if (s.error) return;
    const alarm = watchdog(s, { stallMin: cfg.stallMin });
    if (alarm && alarm !== alerted) {
      alerted = alarm;
      const msg =
        alarm === 'died'
          ? `The loop process (pid ${s.loop.pid}) is gone while ${s.counts.todo} task(s) are left. Start it again with loop-kit start.`
          : `No agent activity for ${cfg.stallMin} min on ${s.loop.task ?? 'the current task'}.`;
      await notify({ kind: alarm, title: alarm === 'died' ? 'loop died' : 'loop looks stuck', message: msg });
      log(`[watchdog] ${alarm}: ${msg}`);
    }
    if (!alarm) alerted = null;
    if (exitWhenIdle && monitorShouldExit(s, { idleMin: 30 })) {
      log('[monitor] loop has been over for 30 min; exiting');
      process.exit(0);
    }
  }, 15_000);

  // Plan usage: agents report it with every call; when none ran for usageProbeMin, ask with one tiny call.
  let probing = false;
  const usageTimer = setInterval(async () => {
    if (!cfg.usageProbeMin || probing || !probeUsage) return;
    const u = readUsage(ws);
    if (u?.at && Date.now() - Date.parse(u.at) < cfg.usageProbeMin * 60_000) return;
    const hb = heartbeat(ws);
    if (hb && pidAlive(hb.pid) && hb.state === 'running') return;
    probing = true;
    try {
      const r = await probeUsage({ cwd: ws });
      if (r) writeJsonAtomic(paths(ws).usage, { ...r, at: new Date().toISOString(), source: 'probe' });
    } finally {
      probing = false;
    }
  }, usageCheckMs);

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(listenPort, host, () => {
      const p = server.address().port;
      allowedHosts = new Set([`127.0.0.1:${p}`, `localhost:${p}`]);
      const url = `http://${host}:${p}`;
      log(`loop-kit monitor: ${url}`);
      resolve({
        url,
        close: () => {
          clearInterval(pump);
          clearInterval(dog);
          clearInterval(usageTimer);
          stopInbox?.();
          for (const c of clients) c.end();
          server.closeAllConnections?.();
          server.close();
        },
      });
    });
  });
}

function safeState(ws) {
  try {
    return buildState(ws);
  } catch (e) {
    return { error: e.message, serverTime: new Date().toISOString() };
  }
}
