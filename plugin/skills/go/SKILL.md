---
name: go
description: Zero-command mode - the user gives a PRD (pasted text, a file or a link) and Claude does everything else - phone notifications, workspace, repo detection, the plan, the phone desk and an unattended start after a phone-announced hold. Use when the user runs /loop-kit:go, or says "here is the PRD, build it", "ye rahi PRD", or hands over a PRD for the loop.
---

# /loop-kit:go: PRD in, loop running

The person using this does not want to run any command or edit any file. They give you a PRD; you do everything else. Their only jobs: install the ntfy app once and, optionally, react from their phone. Keep chat to the minimum: at most two short questions in the whole flow, and only when you truly cannot decide.

## Find the CLI
Use `loop-kit` if it is on PATH; otherwise `node "$(ls -d ~/.claude/plugins/cache/*/loop-kit/*/ | sort -V | tail -1)bin/loop-kit.mjs"`. Below, `loop-kit` means whichever works. The plugin folder is that path without `bin/loop-kit.mjs`.

## 1. Phone (only the first time on this laptop)
Run `loop-kit doctor`. If it says no notifications are set up:
1. Run `loop-kit setup --channel ntfy --no-test`.
2. Tell the user, in short lines: install the **ntfy** app, tap **+**, paste the topic (show it in a code block), tick "Instant delivery", leave "Use another server" off, tap Subscribe.
3. Ask them to say "done", then run `loop-kit notify-test` and ask if it arrived. This is the only setup interaction.

Fix any other ✗ from doctor yourself if you can. If something only they can fix remains (Claude Code too old, no git), tell them in one line and stop.

## 2. The PRD
- Pasted text: use it as is.
- A file path: read it.
- A link: fetch it with the tools you have (a Confluence/Notion/Google Docs/Jira connector, or a web fetch for public pages). If you can't read it, ask them to paste it.

Pick a short kebab-case run name from the PRD's subject (for example `order-edit`).

## 3. Workspace
Run `loop-kit init ~/loop-runs/<run> --run <run>` (add `-2` if the folder exists). Write the PRD into `prd.md`, keeping its title, with the source link at the top if there was one.

## 4. Repos
Decide which repos the PRD touches:
- The repo you were started in (if any) is the first candidate.
- Look at sibling folders of that repo (`ls ..`) and at names the PRD or the repo's CLAUDE.md mention (backend services, os-* repos, apps).
- Run `loop-kit detect <path> [<path>...]` on the candidates and use its `check` and `method`. If `check` is null, read the repo's README/CLAUDE.md for its test command; if there is none, leave the repo out.
- Write `loop.config.json`: `run`; `repos` (name → `path` relative to the workspace, `check`, `method`); `budget` (`perTaskUsd` 3, `perRunUsd` 50, unless the PRD is tiny or huge); `holdMin` 10.

Ask the user only if you can't tell which repo owns part of the work ("Which repo owns the backend part: api or payments?"), with your recommendation.

## 5. Plan, deciding for them
Read and follow `<plugin folder>/skills/plan/SKILL.md`, with one change: **don't ask the open questions; decide them.** For each point the PRD leaves open, choose the option most consistent with the PRD and the existing code. Write each one into prd.md under `## Decisions (made by Claude; change from the desk)` as one bullet: the decision, then a short reason. The loop sends these to the phone. Then write tasks.json and run `loop-kit validate` until clean.

## 6. Start
1. Run `loop-kit doctor --checks`.
   - A red repo check: don't start. Tell the user which repo and the failing output in two lines, since the loop can't work on a red repo.
   - Uncommitted changes in a repo: tell them. Don't stash their work.
2. Run `loop-kit start --background --hold 10`. The loop sends the plan summary to the phone and starts by itself after 10 minutes unless they stop or change it from the desk.
3. Run `loop-kit desk --new-window` to open the phone desk in a new terminal window. If it fails, tell them to run `loop-kit desk` in a terminal.
4. Run `loop-kit status` once to confirm it shows `pending`.

## 7. Tell the user (short)
- The plan in one line (N tasks across which repos), and that the decisions went to their phone.
- "Starts at HH:MM by itself. To stop or change something, open the **loop-desk-<run>** session in the Claude app."
- "You'll get a notification when it needs you or finishes. Keep the laptop on power with the lid open."
- The monitor link: http://127.0.0.1:4400

Then stop. Don't watch the loop from this session.
