---
name: start
description: Start the autonomous loop for a planned loop-kit workspace, with preflight checks, the live monitor and the phone desk. Use when the user runs /loop-kit:start or asks to start, run or resume the loop.
---

# Start the loop

## Find the CLI
Use `loop-kit` if it is on PATH. Otherwise: `node "$(ls -d ~/.claude/plugins/cache/*/loop-kit/*/ | sort -V | tail -1)bin/loop-kit.mjs"`. Below, `loop-kit` means whichever works.

## Steps
1. You must be in the workspace (the folder with `loop.config.json`). Run `loop-kit doctor --checks`. It runs each repo's check command, which can take minutes. Fix or explain every ✗. Don't start with a red check: the loop could not tell its own failures from old ones.
2. Remind the user, in a short list, what to have before they walk away:
   - laptop on power, lid open (the loop keeps it awake with caffeinate on macOS)
   - test credentials or tokens the repos need are fresh (a `preflight` list in loop.config.json can check them)
   - notifications work (`loop-kit notify-test`)
3. Start it in the background so it survives this session: `loop-kit start --background`. It prints the pid, the log path and the monitor URL (http://127.0.0.1:4400 by default).
4. The phone desk needs an interactive terminal, so you can't start it for them. Tell them to open a new terminal tab in this folder and run `loop-kit desk`, then open that Remote Control session ("loop-desk-<run>") in the Claude app on their phone. From there they can ask for status and answer questions.
5. Tell them how to stop it: `loop-kit stop` (from any terminal, or ask the desk).
6. Check once that it is alive: `loop-kit status` should show `loop: running`. Then you're done. Don't watch the loop from this session.
