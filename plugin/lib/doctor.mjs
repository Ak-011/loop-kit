// Laptop and workspace checks. Each row: { level: 'ok' | 'warn' | 'error', label, fix? }.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { loadProject, readTasks, loadUser, userConfigPath, paths } from './workspace.mjs';
import { validateTasks } from './tasks.mjs';
import { gitOk, git } from './exec.mjs';

export const MIN = { node: [20, 0, 0], claude: [2, 1, 0], git: [2, 30, 0] };

export function parseVersion(s) {
  const m = String(s).match(/(\d+)\.(\d+)\.(\d+)/);
  return m ? m.slice(1).map(Number) : null;
}

export function atLeast(v, min) {
  for (let i = 0; i < 3; i++) {
    if (v[i] > min[i]) return true;
    if (v[i] < min[i]) return false;
  }
  return true;
}

// ~/.local/bin/loop-kit: runs the newest installed copy of the plugin, or LOOP_KIT_HOME (a git clone) when set.
export function wrapperScript() {
  return `#!/bin/sh
# loop-kit CLI wrapper (written by loop-kit setup)
R="\${LOOP_KIT_HOME:-}"
if [ -z "$R" ]; then
  R=$(ls -d "$HOME"/.claude/plugins/cache/*/loop-kit/*/ 2>/dev/null | sort -V | tail -1) # highest version, not newest folder date
  R="\${R%/}"
fi
if [ -z "$R" ] || [ ! -f "$R/bin/loop-kit.mjs" ]; then
  echo "loop-kit: plugin not found. Install it: claude plugin install loop-kit@loop-kit" >&2
  exit 1
fi
exec node "$R/bin/loop-kit.mjs" "$@"
`;
}

export function newTopic() {
  return `loopkit-${randomBytes(12).toString('hex')}`;
}

function versionOf(cmd, args = ['--version']) {
  try {
    return execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000 }).toString().trim();
  } catch {
    return null;
  }
}

export function checkTools() {
  const rows = [];
  const node = parseVersion(process.version);
  rows.push(atLeast(node, MIN.node) ? { level: 'ok', label: `Node ${process.version}` } : { level: 'error', label: `Node ${process.version} is too old`, fix: 'Install Node 20 or newer' });

  const g = versionOf('git');
  const gv = g && parseVersion(g);
  rows.push(gv && atLeast(gv, MIN.git) ? { level: 'ok', label: g } : { level: 'error', label: g ? `${g} is too old` : 'git not found', fix: 'Install git 2.30+' });

  const c = versionOf(process.env.LOOP_KIT_CLAUDE || 'claude');
  const cv = c && parseVersion(c);
  if (!cv) rows.push({ level: 'error', label: 'claude (Claude Code CLI) not found on PATH', fix: 'Install Claude Code: https://code.claude.com' });
  else if (!atLeast(cv, MIN.claude)) rows.push({ level: 'error', label: `Claude Code ${c} is too old`, fix: 'Run: claude update' });
  else {
    const help = versionOf(process.env.LOOP_KIT_CLAUDE || 'claude', ['--help']) ?? '';
    const missing = ['--max-budget-usd', '--settings', '--permission-mode', '--remote-control'].filter((f) => !help.includes(f));
    rows.push(missing.length ? { level: 'warn', label: `Claude Code ${c} lacks ${missing.join(', ')}`, fix: 'Run: claude update' } : { level: 'ok', label: `Claude Code ${c}` });
  }

  if (process.platform === 'darwin') rows.push({ level: 'ok', label: 'keep-awake: caffeinate (macOS)' });
  else if (process.platform === 'linux') {
    rows.push(versionOf('systemd-inhibit') ? { level: 'ok', label: 'keep-awake: systemd-inhibit' } : { level: 'warn', label: 'no keep-awake tool', fix: 'Stop the machine from sleeping while the loop runs' });
  } else rows.push({ level: 'warn', label: `untested platform ${process.platform}`, fix: 'Use macOS, Linux or WSL' });
  return rows;
}

export function checkUser() {
  const rows = [];
  const u = loadUser();
  const ch = u.notify?.channel ?? 'none';
  if (ch === 'none') rows.push({ level: 'warn', label: 'no phone notifications set up', fix: 'Run: loop-kit setup' });
  else if (ch === 'ntfy' && !u.notify.ntfyTopic) rows.push({ level: 'error', label: 'ntfy chosen but no topic', fix: 'Run: loop-kit setup' });
  else if (ch === 'slack' && !u.notify.slackWebhook) rows.push({ level: 'error', label: 'slack chosen but no webhook', fix: 'Run: loop-kit setup' });
  else rows.push({ level: 'ok', label: `notifications: ${ch} (${userConfigPath()})` });

  const wrapper = join(homedir(), '.local', 'bin', 'loop-kit');
  const onPath = (process.env.PATH ?? '').split(':').includes(join(homedir(), '.local', 'bin'));
  if (!existsSync(wrapper)) rows.push({ level: 'warn', label: '`loop-kit` command not installed', fix: 'Run: loop-kit setup (or node <plugin>/bin/loop-kit.mjs setup)' });
  else if (!onPath) rows.push({ level: 'warn', label: '~/.local/bin is not on PATH', fix: 'Add to your shell profile: export PATH="$HOME/.local/bin:$PATH"' });
  else rows.push({ level: 'ok', label: '`loop-kit` command on PATH' });
  return rows;
}

export function checkWorkspace(ws) {
  const rows = [];
  let cfg;
  try {
    cfg = loadProject(ws);
    rows.push({ level: 'ok', label: `loop.config.json: run "${cfg.run}", ${Object.keys(cfg.repos).length} repo(s)` });
  } catch (e) {
    return [{ level: 'error', label: e.message }];
  }
  for (const [name, r] of Object.entries(cfg.repos)) {
    if (!existsSync(r.path) || !gitOk(r.path, 'rev-parse', '--git-dir')) {
      rows.push({ level: 'error', label: `repo ${name}: ${r.path} is not a git repository`, fix: 'Fix "path" in loop.config.json (relative to the workspace)' });
      continue;
    }
    const dirty = git(r.path, 'status', '--porcelain') !== '';
    const branch = git(r.path, 'rev-parse', '--abbrev-ref', 'HEAD');
    rows.push(
      dirty
        ? { level: 'warn', label: `repo ${name}: uncommitted changes on ${branch}`, fix: 'Commit or stash them before loop-kit start' }
        : { level: 'ok', label: `repo ${name}: clean on ${branch} (loop works on ${cfg.branchName})` },
    );
  }
  try {
    const doc = readTasks(ws);
    const errs = validateTasks(doc, Object.keys(cfg.repos));
    rows.push(errs.length ? { level: 'error', label: `tasks.json: ${errs.join('; ')}`, fix: 'Fix tasks.json or regenerate it with /loop-kit:plan' } : { level: 'ok', label: `tasks.json: ${doc.tasks.length} task(s)` });
    if (!errs.length && doc.tasks.every((t) => t.status === 'skipped')) rows.push({ level: 'warn', label: 'tasks.json only has the example task', fix: 'Run /loop-kit:plan' });
  } catch (e) {
    rows.push({ level: 'error', label: `tasks.json: ${e.message}`, fix: 'Run /loop-kit:plan' });
  }
  const prd = existsSync(paths(ws).prd) ? readFileSync(paths(ws).prd, 'utf8') : '';
  if (!prd.trim() || prd.includes('Paste or write the PRD here.')) rows.push({ level: 'error', label: 'prd.md is empty or still the placeholder', fix: 'Put the PRD in prd.md' });
  else rows.push({ level: 'ok', label: `prd.md (${prd.length} chars)` });
  return rows;
}

export function formatRows(rows) {
  const icon = { ok: '✓', warn: '⚠', error: '✗' };
  return rows.map((r) => `  ${icon[r.level]} ${r.label}${r.fix && r.level !== 'ok' ? `\n      → ${r.fix}` : ''}`).join('\n');
}
