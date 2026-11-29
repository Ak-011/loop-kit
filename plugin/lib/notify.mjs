// Phone / desktop notifications. Never throws: a failed notification must not stop the loop.
import { spawn } from 'node:child_process';
import { paths, appendJsonl } from './workspace.mjs';

const HIGH = new Set(['needs-human', 'blocked', 'stalled', 'died']);

export function makeNotifier({ user, cfg, ws, fetchFn = globalThis.fetch, platform = process.platform }) {
  const n = user?.notify ?? { channel: 'none' };
  return async function notify({ kind, title, message = '' }) {
    const fullTitle = `[${cfg.run}] ${title}`;
    const body = String(message).slice(0, 600);
    const record = { at: new Date().toISOString(), kind, title: fullTitle, message: body, channel: n.channel };
    if (!cfg.notifyOn?.includes(kind)) {
      appendJsonl(paths(ws).notifications, { ...record, sent: false });
      return;
    }
    let error = null;
    try {
      await send(n, { kind, fullTitle, body, fetchFn, platform });
    } catch (e) {
      error = e.message;
    }
    appendJsonl(paths(ws).notifications, { ...record, sent: !error, error });
  };
}

export async function send(n, { kind, fullTitle, body, fetchFn = globalThis.fetch, platform = process.platform }) {
  switch (n.channel) {
    case 'ntfy': {
      if (!n.ntfyTopic) throw new Error('ntfyTopic missing');
      const server = (n.ntfyServer || 'https://ntfy.sh').replace(/\/$/, '');
      const url = `${server}/${encodeURIComponent(n.ntfyTopic)}`;
      const acts = actions(kind, fullTitle, url);
      const headers = { Title: ascii(fullTitle), Priority: HIGH.has(kind) ? 'high' : 'default', Tags: `${tag(kind)},loopkit` };
      if (acts) headers.Actions = acts;
      const res = await fetchFn(url, { method: 'POST', headers, body: (body || fullTitle) + replyHint(kind, fullTitle) });
      if (!res.ok) throw new Error(`ntfy answered ${res.status}`);
      break;
    }
    case 'slack': {
      if (!n.slackWebhook) throw new Error('slackWebhook missing');
      const res = await fetchFn(n.slackWebhook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: `*${fullTitle}*\n${body}` }),
      });
      if (!res.ok) throw new Error(`slack answered ${res.status}`);
      break;
    }
    case 'mac':
      break;
    case 'none':
    case undefined:
      return;
    default:
      throw new Error(`unknown notify channel ${n.channel}`);
  }
  if ((n.channel === 'mac' || n.alsoMac) && platform === 'darwin') macNotify(fullTitle, body);
}

function macNotify(title, body) {
  const q = (s) => `"${String(s).replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
  try {
    spawn('osascript', ['-e', `display notification ${q(body.slice(0, 200))} with title ${q(title)}`], { stdio: 'ignore', detached: true }).unref();
  } catch {}
}

// Buttons on the notification. Each one posts a reply to the same topic, which the inbox runs.
const taskOf = (fullTitle) => fullTitle.match(/^\[[^\]]*\] (\S+) (?:blocked|needs your answer)$/)?.[1];
export function actions(kind, fullTitle, url) {
  const b = (label, cmd) => `http, ${label}, ${url}, method=POST, body=${cmd}, clear=true`;
  const id = taskOf(fullTitle);
  if (kind === 'plan-ready') return [b('Start now', 'go'), b("Don't start", 'stop')].join('; ');
  if (kind === 'blocked' && id) return [b('Retry', `retry ${id}`), b('Skip', `skip ${id}`)].join('; ');
  if (['stalled', 'died', 'waiting', 'started'].includes(kind)) return b('Status', 'status');
  return null;
}
export function replyHint(kind, fullTitle) {
  const id = taskOf(fullTitle);
  if (kind === 'needs-human' && id) return `\n\nReply here: ${id} <your answer>`;
  if (kind === 'plan-ready') return '\n\nReply "go" to start now or "stop" to cancel.';
  return '';
}

const ascii = (s) => s.replace(/[^\x20-\x7e]/g, '?');
const tag = (kind) =>
  ({ 'needs-human': 'question', blocked: 'warning', stalled: 'hourglass', died: 'skull', finished: 'white_check_mark', started: 'rocket', stopped: 'stop_sign' })[kind] ?? 'robot';
