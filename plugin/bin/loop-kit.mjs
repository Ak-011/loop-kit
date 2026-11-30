#!/usr/bin/env node
// loop-kit CLI. Run `loop-kit help`.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, rmSync, writeFileSync, mkdirSync, chmodSync, openSync, readFileSync } from 'node:fs';
import { resolve, dirname, join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { createInterface } from 'node:readline/promises';
import { findWorkspace, loadProject, loadUser, saveUser, paths, readTasks, userConfigPath } from '../lib/workspace.mjs';
import { validateTasks } from '../lib/tasks.mjs';
import { runLoop } from '../lib/loop.mjs';
import { runClaude } from '../lib/agent.mjs';
import { makeNotifier, send } from '../lib/notify.mjs';
import { runShell, git } from '../lib/exec.mjs';
import { answerTask, skipTask, retryTask, addNote, requestStop, statusText, initWorkspace, heartbeat, pidAlive, approve, pauseLoop, resumeLoop, pauseTask, resumeTask, prioritizeTask, preemptTask, runNow, isRunning } from '../lib/commands.mjs';
import { detectRepo } from '../lib/detect.mjs';
import { checkTools, checkUser, checkWorkspace, formatRows, wrapperScript, newTopic } from '../lib/doctor.mjs';
import { buildState } from '../lib/monitor-state.mjs';

const KIT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const VERSION = JSON.parse(readFileSync(join(KIT, '.claude-plugin', 'plugin.json'), 'utf8')).version;

const HELP = `loop-kit ${VERSION}: an autonomous PRD loop for Claude Code

Laptop (once):
  loop-kit setup [--channel ntfy|slack|mac|none] [--topic T] [--server URL] [--webhook URL] [--no-test]
  loop-kit doctor [--checks]          check this laptop (and the workspace you are in)

Workspace (one folder per PRD):
  loop-kit init [dir] [--run name]    create loop.config.json, prd.md, tasks.json, ...
  loop-kit validate                   check tasks.json
  loop-kit detect <repo-path...>      guess each repo's check command and method (JSON)
  loop-kit start [--background] [--hold <min>] [--once] [--skip-checks] [--no-monitor]
                                      --hold: send the plan to your phone and start after <min> unless stopped
  loop-kit status [--json]
  loop-kit monitor [--port N]         live page on http://127.0.0.1:4400
  loop-kit desk [--new-window]        phone remote control (Claude Code Remote Control session)
  loop-kit inbox                      run replies typed in the ntfy app (the monitor does this already)

While it runs (from the desk or a terminal):
  loop-kit answer <ID> "<answer>"     answer a parked question
  loop-kit note "<text>"              standing instruction for every future worker
  loop-kit skip <ID> ["reason"]       drop a task
  loop-kit retry <ID>                 three fresh attempts for a blocked task
  loop-kit pause [ID]                 hold the loop after this step, or hold just one task
  loop-kit resume [ID]                carry on (the loop, or that task)
  loop-kit next <ID>                  put a task first in the queue (with what it waits for)
  loop-kit now <ID> [--instead-of ID]  run a task as soon as a slot is free, or in place of a running one
  loop-kit stop-task <ID>             stop the running task now and pause it
  loop-kit approve                    start now instead of waiting out the hold
  loop-kit stop                       stop after the current step (or cancel during the hold)
  loop-kit notify-test                send a test notification

Options: --ws <dir> picks the workspace (default: nearest folder with loop.config.json).`;

// ---------- args ----------
const VALUE_FLAGS = new Set(['ws', 'run', 'channel', 'topic', 'server', 'webhook', 'port', 'hold', 'instead-of']);
const argv = process.argv.slice(2);
const cmd = argv[0] && !argv[0].startsWith('--') ? argv.shift() : 'help';
const flags = {};
const pos = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith('--')) {
    const [k, v] = a.slice(2).split('=');
    if (v !== undefined) flags[k] = v;
    else if (argv[i + 1] && !argv[i + 1].startsWith('--') && VALUE_FLAGS.has(k)) flags[k] = argv[++i];
    else flags[k] = true;
  } else pos.push(a);
}
function die(msg, code = 1) {
  console.error(`loop-kit: ${msg}`);
  process.exit(code);
}
function ws() {
  const w = flags.ws ? resolve(flags.ws) : findWorkspace();
  if (!w) die('no loop.config.json here or in any parent folder. Run `loop-kit init` first, or pass --ws <dir>.');
  return w;
}
const now = () => new Date().toISOString();

// ---------- commands ----------
const commands = {
  help: () => console.log(HELP),
  version: () => console.log(VERSION),

  init: () => {
    const dir = resolve(pos[0] ?? '.');
    const run = flags.run ?? (basename(dir).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'my-prd');
    initWorkspace(dir, { run });
    console.log(`Workspace ready in ${dir} (run "${run}").
Next:
  1. put the PRD in prd.md
  2. list your repos in loop.config.json (path relative to this folder, check = the command that must pass)
  3. in Claude Code, from this folder: /loop-kit:plan
  4. loop-kit start`);
  },

  setup: async () => {
    const user = loadUser();
    let channel = flags.channel;
    const tty = process.stdin.isTTY && !channel;
    const rl = tty ? createInterface({ input: process.stdin, output: process.stdout }) : null;
    if (tty) {
      console.log('Where should the loop reach you?\n  1) ntfy: free phone push app, 2 minutes (recommended)\n  2) slack: incoming webhook\n  3) mac: desktop notifications only\n  4) none');
      channel = { 1: 'ntfy', 2: 'slack', 3: 'mac', 4: 'none' }[(await rl.question('Choose 1-4 [1]: ')).trim() || '1'] ?? 'ntfy';
    }
    channel ??= 'ntfy';
    const notify = { channel };
    if (channel === 'ntfy') {
      notify.ntfyTopic = flags.topic ?? user.notify?.ntfyTopic ?? newTopic();
      notify.ntfyServer = flags.server ?? user.notify?.ntfyServer ?? 'https://ntfy.sh';
      notify.alsoMac = process.platform === 'darwin';
      console.log(`\nntfy topic: ${notify.ntfyTopic}
  1. Install the "ntfy" app (App Store / Play Store).
  2. Tap +, subscribe to the topic above (server ${notify.ntfyServer}).
  The topic name is your password: don't share it. Messages are short status lines (task id, title, question); no code.`);
      if (tty) await rl.question('\nPress Enter when you have subscribed... ');
    } else if (channel === 'slack') {
      notify.slackWebhook = flags.webhook ?? (tty ? (await rl.question('Slack incoming webhook URL: ')).trim() : user.notify?.slackWebhook);
      if (!/^https:\/\/hooks\.slack\.com\//.test(notify.slackWebhook ?? '')) die('that is not a Slack incoming webhook URL (https://hooks.slack.com/...)');
      notify.alsoMac = process.platform === 'darwin';
    }
    saveUser({ ...user, notify });
    console.log(`Saved ${userConfigPath()} (only on this laptop, owner-readable).`);
    installWrapper();
    if (channel !== 'none' && !flags['no-test']) {
      try {
        await send(notify, { kind: 'started', fullTitle: '[loop-kit] test notification', body: 'If you can read this on your phone, setup works.' });
        console.log('Test notification sent.');
        if (tty) {
          const ok = (await rl.question('Did it arrive? [Y/n] ')).trim().toLowerCase();
          if (ok === 'n') console.log('Check the topic/webhook, then run `loop-kit setup` again.');
        }
      } catch (e) {
        console.log(`Test notification failed: ${e.message}`);
      }
    }
    rl?.close();
    console.log('\nNext: `loop-kit doctor` to check the rest of this laptop.');
  },

  doctor: async () => {
    let rows = [...checkTools(), ...checkUser()];
    console.log('Laptop\n' + formatRows(rows));
    const w = flags.ws ? resolve(flags.ws) : findWorkspace();
    if (w) {
      const wr = checkWorkspace(w);
      console.log(`\nWorkspace ${w}\n` + formatRows(wr));
      rows = rows.concat(wr);
      if (flags.checks) {
        const cr = await runRepoChecks(loadProject(w));
        console.log('\nRepo checks\n' + formatRows(cr));
        rows = rows.concat(cr);
      }
    } else console.log('\n(no workspace here; run from a folder with loop.config.json to check it)');
    const errors = rows.filter((r) => r.level === 'error').length;
    console.log(errors ? `\n${errors} problem(s) to fix.` : '\nAll good.');
    process.exitCode = errors ? 1 : 0;
  },

  validate: () => {
    const w = ws();
    const errs = validateTasks(readTasks(w), Object.keys(loadProject(w).repos));
    if (errs.length) die(`tasks.json:\n  - ${errs.join('\n  - ')}`);
    console.log(`tasks.json OK (${readTasks(w).tasks.length} tasks)`);
  },

  start: async () => {
    const w = ws();
    const cfg = loadProject(w);
    const p = paths(w);
    mkdirSync(p.state, { recursive: true });
    const hb = heartbeat(w);
    if (hb && pidAlive(hb.pid) && ['running', 'waiting'].includes(hb.state) && hb.pid !== process.pid) die(`a loop is already running for this workspace (pid ${hb.pid}). \`loop-kit stop\` first.`);
    rmSync(p.stop, { force: true });

    if (!flags['skip-preflight']) {
      const rows = [...checkTools(), ...checkUser(), ...checkWorkspace(w)];
      const doc = readTasks(w);
      // dirty repos are fine only when the loop itself left those changes (a retry in progress)
      for (const [name, r] of Object.entries(cfg.repos)) {
        if (existsSync(r.path) && git(r.path, 'status', '--porcelain') && !doc.leftovers?.[name]) {
          rows.push({ level: 'error', label: `repo ${name} has uncommitted changes the loop did not make`, fix: 'Commit or stash them first' });
        }
      }
      if (!flags['skip-checks']) rows.push(...(await runRepoChecks(cfg)));
      for (const c of cfg.preflight ?? []) {
        const r = await runShell(c, { cwd: w, timeoutMs: 5 * 60_000 });
        rows.push(r.code === 0 ? { level: 'ok', label: `preflight: ${c}` } : { level: 'error', label: `preflight failed: ${c}`, fix: r.output.slice(-300) });
      }
      console.log('Preflight\n' + formatRows(rows));
      if (rows.some((r) => r.level === 'error')) die('fix the problems above, then start again.');
    }

    if (flags.background) {
      const log = openSync(join(p.state, 'loop.log'), 'a');
      const args = [fileURLToPath(import.meta.url), 'start', '--ws', w, '--skip-preflight', ...(flags['no-monitor'] ? ['--no-monitor'] : []), ...(flags.hold ? ['--hold', String(flags.hold)] : [])];
      const child = spawn(process.execPath, args, { detached: true, stdio: ['ignore', log, log] });
      child.unref();
      console.log(`Loop started in the background (pid ${child.pid}). Log: ${join(p.state, 'loop.log')}`);
      if (!flags['no-monitor']) console.log(`Monitor: http://127.0.0.1:${cfg.monitorPort}`);
      console.log('You can close this terminal. Phone: `loop-kit desk` (in a terminal you leave open).');
      return;
    }

    if (!flags['no-monitor']) await ensureMonitor(w, cfg);
    keepAwake();
    const user = loadUser();
    const notifier = makeNotifier({ user, cfg, ws: w });
    const deps = {
      runShell,
      now,
      notify: async (n) => {
        console.log(`${stamp()} 🔔 ${n.kind}: ${n.title}${n.message ? ' · ' + n.message.split('\n')[0] : ''}`);
        await notifier(n);
      },
      runAgent: async (args) => {
        console.log(`${stamp()} ▶ ${args.task.id} ${args.role} (attempt ${args.attempt}) in ${args.repoName}`);
        const r = await runClaude({
          ...args,
          claudeBin: process.env.LOOP_KIT_CLAUDE || 'claude',
          permissionMode: cfg.permissionMode,
          model: cfg.model,
          timeoutMs: cfg.agentTimeoutMin * 60_000,
          kitRoot: KIT,
          useApiKey: !!cfg.useApiKey,
        });
        console.log(`${stamp()}   ${args.task.id} ${args.role} finished${r.error ? ` with error: ${r.error}` : ''} ($${(r.costUsd ?? 0).toFixed(2)})`);
        return r;
      },
    };
    console.log(`${stamp()} loop "${cfg.run}" started (pid ${process.pid}). Stop with: loop-kit stop`);
    const holdMs = flags.hold ? Math.max(0, Number(flags.hold === true ? cfg.holdMin : flags.hold)) * 60_000 : 0;
    const end = await runLoop({ ws: w, cfg, deps, once: !!flags.once, pollMs: cfg.pollSec * 1000, holdMs });
    console.log(`${stamp()} loop ended: ${end.state}${end.message ? ' · ' + end.message : ''}`);
    console.log(statusText(w));
    process.exitCode = end.state === 'done' ? 0 : end.state === 'stopped' ? 0 : 1;
  },

  status: () => {
    const w = ws();
    if (flags.json) console.log(JSON.stringify(buildState(w), null, 2));
    else console.log(statusText(w));
  },

  answer: async () => {
    const [id, ...words] = pos;
    if (!id || !words.length) die('usage: loop-kit answer <ID> "<answer>"');
    await answerTask(ws(), id, words.join(' '));
    console.log(`${id} answered; back in the queue. The loop picks it up within ~30 s.`);
  },
  note: async () => {
    if (!pos.length) die('usage: loop-kit note "<text>"');
    await addNote(ws(), pos.join(' '));
    console.log('Noted. Every future worker reads it.');
  },
  skip: async () => {
    const [id, ...why] = pos;
    if (!id) die('usage: loop-kit skip <ID> ["reason"]');
    await skipTask(ws(), id, why.join(' '));
    console.log(`${id} skipped.`);
  },
  retry: async () => {
    if (!pos[0]) die('usage: loop-kit retry <ID>');
    await retryTask(ws(), pos[0]);
    console.log(`${pos[0]} queued with fresh attempts.`);
  },
  pause: async () => {
    const w = ws();
    if (pos[0]) {
      await pauseTask(w, pos[0]);
      return console.log(`${pos[0]} paused; the loop works around it. \`loop-kit resume ${pos[0]}\` to bring it back.`);
    }
    pauseLoop(w);
    console.log('Pausing: the loop holds after the current step. `loop-kit resume` to carry on.');
  },
  resume: async () => {
    const w = ws();
    if (pos[0]) {
      await resumeTask(w, pos[0]);
      return console.log(`${pos[0]} back in the queue.`);
    }
    resumeLoop(w);
    console.log('Resumed.');
  },
  next: async () => {
    if (!pos[0]) die('usage: loop-kit next <ID>');
    const { waitsFor } = await prioritizeTask(ws(), pos[0]);
    console.log(waitsFor.length ? `${pos[0]} is first in line, but it still waits for ${waitsFor.map((w) => `${w.id} (${w.why})`).join(', ')}.` : `${pos[0]} is next in line.`);
  },
  now: async () => {
    if (!pos[0]) die('usage: loop-kit now <ID> [--instead-of <RUNNING-ID>]');
    const w = ws(), replace = flags['instead-of'] ? String(flags['instead-of']) : null;
    if (replace && !isRunning(heartbeat(w), replace)) die(`${replace} is not running right now.`);
    const { waitsFor } = await runNow(w, pos[0], { replace });
    console.log(waitsFor.length ? `${pos[0]} is first in line, but it still waits for ${waitsFor.map((x) => `${x.id} (${x.why})`).join(', ')}.` : replace ? `Stopping ${replace}; ${pos[0]} starts in its place.` : `${pos[0]} starts as soon as a slot is free.`);
  },
  'stop-task': async () => {
    if (!pos[0]) die('usage: loop-kit stop-task <ID>');
    const w = ws(), hb = heartbeat(w);
    if (!isRunning(hb, pos[0])) die(`${pos[0]} is not running right now.`);
    await preemptTask(w, pos[0], { pause: true });
    console.log(`Stopping ${pos[0]} now and pausing it; \`loop-kit resume ${pos[0]}\` brings it back.`);
  },
  approve: () => {
    const w = ws();
    const hb = heartbeat(w);
    if (!hb || hb.state !== 'pending' || !pidAlive(hb.pid)) die('the loop is not holding a plan right now.');
    approve(w);
    console.log('Approved: the loop starts within a second.');
  },
  detect: () => {
    if (!pos.length) die('usage: loop-kit detect <repo-path...>');
    console.log(JSON.stringify(pos.map((d) => detectRepo(d)), null, 2));
  },
  stop: () => {
    requestStop(ws());
    console.log('Stop requested. The loop stops before its next step (a running agent finishes first).');
  },

  monitor: async () => {
    const { startMonitor } = await import('../monitor/server.mjs');
    const w = ws();
    await startMonitor(w, { port: flags.port ? Number(flags.port) : undefined, inbox: true });
  },

  // replies from the ntfy app, on their own (the monitor already runs this for new runs)
  inbox: async () => {
    const { startInbox } = await import('../lib/inbox.mjs');
    const w = ws();
    const stop = startInbox({ ws: w, cfg: loadProject(w), user: loadUser(), log: (m) => console.log(`[inbox] ${m}`), exitWhenIdle: true, onExit: () => process.exit(0) });
    if (!stop) { console.log('Phone replies need the ntfy channel (loop-kit setup), and only one inbox per run can run.'); process.exit(1); }
    console.log('Listening for replies in the ntfy app. Ctrl+C to stop.');
  },

  desk: () => {
    const w = ws();
    if (flags['new-window']) return openDeskWindow(w);
    const cfg = loadProject(w);
    const prompt = readFileSync(join(KIT, 'prompts', 'desk.md'), 'utf8').replaceAll('{{RUN}}', cfg.run).replaceAll('{{WS}}', w);
    const name = `loop-desk-${cfg.run}`;
    console.log(`Starting the desk as Remote Control session "${name}". Open it from the Claude app on your phone. Leave this terminal open.`);
    const child = spawn(
      process.env.LOOP_KIT_CLAUDE || 'claude',
      ['--remote-control', name, '--append-system-prompt', prompt, '--allowedTools', 'Bash(loop-kit *)', 'Read', 'Grep', 'Glob'],
      { cwd: w, stdio: 'inherit' },
    );
    child.on('exit', (code) => process.exit(code ?? 0));
  },

  'notify-test': async () => {
    const w = flags.ws || findWorkspace() ? ws() : null;
    const user = loadUser();
    if ((user.notify?.channel ?? 'none') === 'none') die('no notifier set up. Run `loop-kit setup`.');
    await send(user.notify, { kind: 'started', fullTitle: `[${w ? loadProject(w).run : 'loop-kit'}] test notification`, body: 'loop-kit can reach you.' });
    console.log(`Sent via ${user.notify.channel}.`);
  },
};

// ---------- helpers ----------
async function runRepoChecks(cfg) {
  const rows = [];
  for (const [name, r] of Object.entries(cfg.repos)) {
    process.stdout.write(`  … ${name}: ${r.check}\r`);
    const res = await runShell(r.check, { cwd: r.path, timeoutMs: cfg.verifyTimeoutMin * 60_000 });
    rows.push(
      res.code === 0
        ? { level: 'ok', label: `repo ${name}: \`${r.check}\` green (${Math.round(res.ms / 1000)}s)` }
        : { level: 'error', label: `repo ${name}: \`${r.check}\` is red before the loop started`, fix: `Fix it first, or the loop can't tell its own failures apart. Last output: ${res.output.slice(-300).replace(/\s+/g, ' ')}` },
    );
  }
  return rows;
}

async function ensureMonitor(w, cfg) {
  const url = `http://127.0.0.1:${cfg.monitorPort}`;
  try {
    const r = await fetch(`${url}/api/state`, { signal: AbortSignal.timeout(1000) });
    if (r.ok && (await r.json()).run === cfg.run) return console.log(`Monitor already running: ${url}`);
    if (r.ok) return console.log(`Port ${cfg.monitorPort} is used by another run's monitor; set "monitorPort" in loop.config.json to see this one.`);
  } catch {}
  const log = openSync(join(paths(w).state, 'monitor.log'), 'a');
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'monitor', '--ws', w], { detached: true, stdio: ['ignore', log, log] });
  child.unref();
  console.log(`Monitor: ${url}`);
}

function keepAwake() {
  if (process.platform === 'darwin') {
    spawn('caffeinate', ['-dimsu', '-w', String(process.pid)], { detached: true, stdio: 'ignore' }).unref();
    console.log('Keep-awake on (caffeinate) while the loop runs. Keep the laptop on power with the lid open.');
  } else console.log('Note: keep this machine from sleeping while the loop runs.');
}

function installWrapper() {
  if (flags['no-wrapper']) return;
  const bin = join(homedir(), '.local', 'bin');
  mkdirSync(bin, { recursive: true });
  const target = join(bin, 'loop-kit');
  writeFileSync(target, wrapperScript());
  chmodSync(target, 0o755);
  const onPath = (process.env.PATH ?? '').split(':').includes(bin);
  console.log(`Installed the \`loop-kit\` command at ${target}.${onPath ? '' : `\n  Add it to PATH: echo 'export PATH="$HOME/.local/bin:$PATH"' >> ~/.zshrc && exec zsh`}`);
}

// Open the desk in its own terminal window, so a Claude session (which has no TTY) can start it.
function openDeskWindow(w) {
  const cli = fileURLToPath(import.meta.url);
  const cmd = `cd ${shq(w)} && ${shq(process.execPath)} ${shq(cli)} desk`;
  if (process.platform === 'darwin') {
    const r = spawnSync('osascript', ['-e', `tell application "Terminal" to do script ${JSON.stringify(cmd)}`, '-e', 'tell application "Terminal" to activate'], { encoding: 'utf8' });
    if (r.status !== 0) die(`could not open Terminal: ${r.stderr.trim()}. Run \`loop-kit desk\` in a terminal yourself.`);
    return console.log('Desk opened in a new Terminal window. Leave it open; use it from the Claude app on your phone.');
  }
  for (const [bin, args] of [['x-terminal-emulator', ['-e', 'sh', '-c', cmd]], ['gnome-terminal', ['--', 'sh', '-c', cmd]], ['konsole', ['-e', 'sh', '-c', cmd]]]) {
    const r = spawnSync('sh', ['-c', `command -v ${bin}`]);
    if (r.status === 0) {
      spawn(bin, args, { detached: true, stdio: 'ignore' }).unref();
      return console.log(`Desk opened in a new ${bin} window.`);
    }
  }
  die('no terminal app found to open. Run `loop-kit desk` in a terminal yourself.');
}
const shq = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;

const stamp = () => new Date().toLocaleTimeString([], { hour12: false });

// ---------- run ----------
if (!commands[cmd]) die(`unknown command "${cmd}". Run \`loop-kit help\`.`);
try {
  await commands[cmd]();
} catch (e) {
  die(e.message);
}
