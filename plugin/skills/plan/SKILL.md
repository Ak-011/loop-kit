---
name: plan
description: Turn the PRD in a loop-kit workspace (prd.md + loop.config.json) into tasks.json for the autonomous loop. Use when the user runs /loop-kit:plan, or asks to plan, break down or split a PRD into loop tasks.
---

# Plan a PRD into tasks.json

The loop will run each task with a fresh agent that knows only the task, the PRD and progress.md, then judge it by commands and a reviewer. So every task must be small, self-contained and checkable by a command. A bad plan is the main reason a loop fails. Take the time.

## Find the CLI
Use `loop-kit` if it is on PATH. Otherwise: `node "$(ls -d ~/.claude/plugins/cache/*/loop-kit/*/ | sort -V | tail -1)bin/loop-kit.mjs"`. Below, `loop-kit` means whichever works.

## Steps
1. **Workspace.** You must be in a folder with `loop.config.json` (else tell the user to run `loop-kit init <dir>` and stop). Read `loop.config.json`, `prd.md` and the existing `tasks.json`. If prd.md is still the placeholder, ask the user for the PRD and stop.
2. **Read the repos** listed in `loop.config.json` enough to plan: their CLAUDE.md / AGENTS.md / README, the test command, and the code areas the PRD touches. Use subagents for wide searches. Don't change any repo.
3. **Settle open questions now.** List what the PRD leaves undecided that changes the work (behaviour, API shape, which repo owns what). Ask the user these in one batch, with your recommended answer for each. Answers go into prd.md under "## Decisions (planning)". Anything still open later becomes a question the loop parks, which costs a round trip, so ask now.
4. **Contract first.** If backend and frontend both change, the first task(s) fix the API contract: request and response shapes, error codes, written where the backend repo keeps specs (OpenAPI or types), plus fixtures the frontend can test against. Frontend tasks then depend only on the contract, not on backend tasks being finished.
5. **Write tasks.json** with this shape:
   ```json
   {
     "prd": "prd.md",
     "tasks": [
       {
         "id": "BE-01",
         "repo": "<a key of loop.config.json repos>",
         "title": "Imperative, specific: Validate removed quantity on order edit",
         "acceptance": ["One observable, testable outcome per line, e.g. 'POST /orders/:id/edit with qty > ordered returns 422 QTY_EXCEEDS'"],
         "details": "Where to look and what to reuse: files, functions, endpoints, fixtures. What NOT to touch.",
         "prd_ref": "the PRD heading this task implements, copied exactly (e.g. \"2. Totals and taxes\")",
         "depends_on": ["CT-01"],
         "verify": "the narrowest command that proves THIS task, e.g. npm test -- order-edit",
         "status": "todo",
         "attempts": 0,
         "notes": ""
       }
     ]
   }
   ```
   Rules:
   - **Size:** one task is about one focused change an agent can finish in under an hour: one endpoint, one validation, one screen state. Split anything bigger.
   - **ids:** a short prefix per repo or area (CT for contract, BE, FE, …) plus a number.
   - **acceptance:** each item can become a test. No "works well", "clean", "handles errors" without saying which error and what happens.
   - **verify:** must exist in that repo and finish in a few minutes. The repo's full `check` from loop.config.json also runs after it, so verify can be narrow.
   - **depends_on:** only real dependencies. Fewer edges means more tasks can run when one is blocked.
   - **prd_ref:** every task names the PRD section (`##` or `###` heading, copied exactly) it delivers. The monitor shows PRD progress by section and flags sections no task covers, so cover every in-scope section.
   - **Order** the array in the order you would build it.
   - Nothing outside the PRD. Integration on a deployed environment is the human's step after the loop; don't plan tasks that need a deploy.
6. **Validate:** run `loop-kit validate` and fix every error.
7. **Show the plan** (skip this when /loop-kit:go called you: it announces the plan on the phone with a hold instead) to the user as a short table (id, repo, title, depends on) plus the decisions you recorded, and ask for approval or edits. Don't start the loop; the user runs `/loop-kit:start` (or `loop-kit start`) when happy.
