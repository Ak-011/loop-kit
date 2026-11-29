// Local live monitor: serves the page, pushes state every second over SSE, and runs
// the watchdog that notifies when the loop dies or stalls. Binds to 127.0.0.1 only.
import { createServer } from 'node:http';
import { readFileSync, statSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildState, watchdog, monitorShouldExit } from '../lib/monitor-state.mjs';
import { paths, loadProject, loadUser } from '../lib/workspace.mjs';
import { makeNotifier } from '../lib/notify.mjs';

const PAGE = join(dirname(fileURLToPath(import.meta.url)), 'index.html');

function signature(ws) {
  const p = paths(ws);
  return [p.tasks, p.events, p.heartbeat, p.checks, p.notifications]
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

export function startMonitor(ws, { port, host = '127.0.0.1', log = console.log, exitWhenIdle = true } = {}) {
  const cfg = loadProject(ws);
  const notify = makeNotifier({ user: loadUser(), cfg, ws });
  const listenPort = port ?? cfg.monitorPort;
  const clients = new Set();

  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    if (url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(readFileSync(PAGE));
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

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(listenPort, host, () => {
      log(`loop-kit monitor: http://${host}:${listenPort}`);
      resolve({
        url: `http://${host}:${listenPort}`,
        close: () => {
          clearInterval(pump);
          clearInterval(dog);
          for (const c of clients) c.end();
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
