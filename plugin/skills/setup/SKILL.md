---
name: setup
description: Set up loop-kit on this laptop - phone notifications (ntfy or Slack), the loop-kit command, and a health check. Use when the user runs /loop-kit:setup, installs loop-kit, or asks why loop-kit notifications or commands don't work.
---

# Set up loop-kit on this laptop

## Find the CLI
Use `loop-kit` if it is on PATH. Otherwise: `node "$(ls -d ~/.claude/plugins/cache/*/loop-kit/*/ | sort -V | tail -1)bin/loop-kit.mjs"`. Below, `loop-kit` means whichever works.

## Steps
1. **Notifications.** Ask the user how the loop should reach their phone, with ntfy as the recommendation:
   - **ntfy** (recommended): a free push app, two minutes, nothing to configure on a server. The messages pass through ntfy.sh, but they are short status lines (task id, title, a question), never code.
   - **Slack**: needs an incoming webhook URL from their workspace (they may need an admin to create one).
   - **mac**: desktop notifications only, no phone.
2. Run setup without prompts (your shell has no TTY):
   - ntfy: `loop-kit setup --channel ntfy --no-test`
   - Slack: `loop-kit setup --channel slack --webhook <url> --no-test`
   - mac: `loop-kit setup --channel mac --no-test`
   It writes `~/.config/loop-kit/config.json` (owner-only) and installs the `loop-kit` command in `~/.local/bin`.
3. For ntfy, show the user the topic the command printed and tell them: install the ntfy app, tap +, subscribe to that exact topic. The topic name is their password; they shouldn't share it.
4. When they say they have subscribed (or set up Slack), run `loop-kit notify-test` and ask whether it arrived. If not, check the topic or webhook and repeat.
5. If the setup output says `~/.local/bin` is not on PATH, tell them the exact line to add to their shell profile.
6. Run `loop-kit doctor` and walk them through every ✗ and ⚠ until the laptop part is clean.
7. Tell them the next step: create a workspace for a PRD with `loop-kit init <folder>`, put the PRD in `prd.md`, list the repos in `loop.config.json`, then `/loop-kit:plan`.
