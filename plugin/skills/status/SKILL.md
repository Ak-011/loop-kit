---
name: status
description: Report what the loop-kit loop has done, is doing, and what is waiting on the human, and help unblock it. Use when the user runs /loop-kit:status or asks how the loop is going, what is blocked, or what it needs from them.
---

# Loop status

Use `loop-kit` if it is on PATH. Otherwise: `node "$(ls -d ~/.claude/plugins/cache/*/loop-kit/*/ | sort -V | tail -1)bin/loop-kit.mjs"`.

1. From the workspace folder, run `loop-kit status`.
2. Report in this order, short:
   - **Waiting on you:** each question, with your recommended answer if the PRD or code suggests one. Offer to run `loop-kit answer <ID> "<answer>"` once they decide.
   - **Blocked:** for each task, read its `notes` in tasks.json and the latest `.loop/logs/<ID>-<n>-*.json`, and explain the cause in one or two lines. Suggest a fix: `loop-kit retry <ID>` after a fix, `loop-kit note "<instruction>"`, or `loop-kit skip <ID>`.
   - **Progress:** done / total, spend against the budget, and the current task.
   - If the status says `loop: not running` while tasks remain, say so plainly and offer `/loop-kit:start`.
3. Change state only when the user asks.
