#!/usr/bin/env node
// Claude Code hook for loop agents only (wired through --settings by the loop).
// Logs one compact line per event for the monitor, and blocks git push in any spelling.
import { readFileSync, appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const run = process.env.LOOP_KIT_RUN;
if (!run) process.exit(0);

let input = {};
try {
  input = JSON.parse(readFileSync(0, 'utf8') || '{}');
} catch {}

const event = input.hook_event_name;
const tool = input.tool_name;
const ti = input.tool_input ?? {};

if (event === 'PreToolUse' && tool === 'Bash' && isPush(String(ti.command ?? ''))) {
  log({ blocked: true, detail: 'git push (blocked)' });
  process.stderr.write('loop-kit: git push is not allowed inside the loop. The loop only commits locally; the human pushes.\n');
  process.exit(2);
}

log({});

function isPush(cmd) {
  return cmd.split(/&&|\|\||[;|\n]/).some((part) => /^\s*(?:\S+=\S+\s+)*git\b.*\bpush\b/.test(part));
}

function detail() {
  if (event === 'Notification') return String(input.message ?? '').slice(0, 160);
  if (!tool) return '';
  if (tool === 'Bash') return String(ti.command ?? '').replace(/\s+/g, ' ').slice(0, 160);
  if (ti.file_path) return String(ti.file_path);
  if (ti.notebook_path) return String(ti.notebook_path);
  if (ti.pattern) return String(ti.pattern).slice(0, 120);
  if (ti.url) return String(ti.url).slice(0, 160);
  if (ti.description) return String(ti.description).slice(0, 120);
  if (ti.subagent_type) return String(ti.subagent_type);
  return '';
}

function log(extra) {
  try {
    const dir = join(run, '.loop');
    mkdirSync(dir, { recursive: true });
    const line = {
      at: new Date().toISOString(),
      task: process.env.LOOP_KIT_TASK ?? null,
      role: process.env.LOOP_KIT_ROLE ?? null,
      event,
      tool: tool ?? null,
      detail: detail(),
      failed: event === 'PostToolUse' && typeof input.tool_response === 'string' ? true : undefined,
      session: input.session_id ? String(input.session_id).slice(0, 8) : undefined,
      ...extra,
    };
    appendFileSync(join(dir, 'events.jsonl'), JSON.stringify(line) + '\n');
  } catch {}
}
