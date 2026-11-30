# loop-kit

Hand Claude Code a PRD, walk away, and come back to finished, reviewed, locally committed work. The loop pings your phone when it needs a decision.

loop-kit is a Claude Code plugin. It takes a PRD, breaks it into small tasks with testable acceptance criteria, and works through them, **two at a time** when they don't depend on each other:

- **A fresh agent per task**, so no context rot. What earlier tasks learned is passed on in `progress.md`.
- **Two tasks at once.** Tasks that don't wait on each other run side by side, each in its own git worktree, so they never step on your checkout or on each other. Their commits land on the loop branch one at a time; a clash makes the task run again on the newest code.
- **Machine checks decide "done".** The loop runs each task's verify command and the repo's check itself; it never takes the agent's word for it.
- **An independent reviewer** (another fresh agent) reads the diff against the acceptance criteria.
- **Local commits only**, on a `loop/<run>` branch. `git push` is blocked; pushing stays with you.
- **It doesn't get stuck on you.** A question parks that task, notifies your phone and the loop moves on. Three failed attempts block the task and notify you.
- **You stay in charge of the order.** *Run now* puts a task into a free slot, or in place of a running one (that one keeps its work and runs again later). *Do next*, *Pause* and *Stop* work the same way, from the monitor, a terminal or your phone.
- **Phone first:** push notifications (ntfy or Slack) you can reply to in the ntfy app (`status`, `FE-04 yes`, `now FE-11`, or just ask "kitna hua?"), plus a *desk*: a Claude Code Remote Control session you talk to from the Claude app.
- **A live monitor** at `http://127.0.0.1:4400`, updated every second. See below.

## What it looks like

The live monitor (a demo run: two tasks running side by side, one question and one blocked task waiting for you). At the top: tasks done, how much of the PRD is covered, what needs you and the spend. The black **Now** card shows every task that is running, which step it is on (pick, build, verify, review, commit) and what comes after:

<img alt="loop-kit monitor: run in numbers, the task line, and the Now card with two tasks running side by side" src="docs/screenshots/overview.png">

The **task map** draws one box per task and an arrow for "this must finish first". **Ready** tasks (everything they need is done) are the ones a free slot can take. Hover a task to light up what it waits for and what it unlocks, and act on it right there: *Run now* (or *Run now instead of* a running task), *Do next*, *Pause*, *Stop now*:

<img alt="The task map with the hover toolbar: Run now instead of WEB-03, Run now instead of API-04, Do next, Pause" src="docs/screenshots/map-run-now.png">

When a task asks something or gets blocked, it shows up in red with the question, the worker's recommendation and an answer box, or the reason and Retry / Skip:

<img alt="Needs your attention: a question with a recommended answer, and a blocked task with Retry and Skip" src="docs/screenshots/questions.png">

Click any task for its panel: its own five steps, actions (stop now, pause, run now, do next, hint + retry) and tabs for tries, activity, tokens and the conversation:

<img alt="Task panel for WEB-03: running the checks, live tool calls, acceptance points and dependencies" src="docs/screenshots/panel.png">

Below that: PRD progress by the PRD's own sections, the room left in your Claude plan and the run budget, the latest commit with the newest checks, the activity feed, and a note box for every worker. It opens in light; the switch at the top right picks Light, Dark or Auto and remembers it. It works on a phone too:

<img alt="The monitor in dark mode" src="docs/screenshots/dark.png">

<img alt="The monitor on a phone" src="docs/screenshots/mobile.png" width="320">

## How it fits together

![How the pieces talk](docs/diagrams/architecture.png)

## Install (once per laptop)

You need Claude Code 2.1+, Node 20+ and git, on macOS, Linux or WSL.

```sh
claude plugin marketplace add Ak-011/loop-kit
claude plugin install loop-kit@loop-kit
```

Then, in Claude Code:

```
/loop-kit:setup
```

Setup asks how to reach you (ntfy is recommended: free, two minutes), sends a test notification, installs the `loop-kit` command into `~/.local/bin`, and runs `loop-kit doctor`.

## Zero-command mode: just hand over the PRD

In Claude Code, from one of the repos the PRD touches:

```
/loop-kit:go  <paste the PRD, or a file path, or a link>
```

Claude does the rest: sets up phone notifications the first time (you install the ntfy app and subscribe to the topic it shows), creates the workspace, finds the repos and their test commands (`loop-kit detect`), plans the tasks and decides the PRD's open points itself (they're listed in `prd.md` under "Decisions"). Then it starts the loop with a **10-minute hold**: the plan and those decisions arrive on your phone, and if you say nothing, the loop starts by itself. The desk opens in its own terminal window, so you can stop or change things from the Claude app on your phone.

That's the whole job for the person with the PRD: hand it over, install ntfy, and react on the phone if they want to.

## Use it step by step

```sh
loop-kit init ~/work/order-edit        # one folder per PRD
cd ~/work/order-edit
# 1. put the PRD in prd.md
# 2. list your repos in loop.config.json
```

```jsonc
// loop.config.json
{
  "run": "order-edit",
  "repos": {
    "backend":  { "path": "../api",       "check": "npm test",      "method": "superpowers" },
    "frontend": { "path": "../web",       "check": "npm run check", "method": "pstack" }
  },
  "budget": { "perTaskUsd": 3, "perRunUsd": 50 }
}
```

Then, in Claude Code from that folder:

```
/loop-kit:plan     # PRD → tasks.json: asks open questions now, contract first, you approve
/loop-kit:start    # preflight (every repo check must be green), then starts in the background
```

Before you leave, open a terminal tab in the workspace and run `loop-kit desk`. Then open the "loop-desk-<run>" session in the Claude app on your phone.

![PRD to PR](docs/diagrams/timeline.png)

## One round

![One round](docs/diagrams/round.png)

1. Pick the first `todo` task whose dependencies are done.
2. Start a fresh `claude -p` worker in that repo with the task, the PRD path, `progress.md`, your answers and notes from earlier attempts. It works test-first and writes a result file: `done`, `question` or `stuck`.
3. **Verify:** the loop runs `task.verify` and the repo's `check`. Red means a failed attempt.
4. **Review:** a fresh reviewer agent gets the staged diff and the acceptance criteria and answers pass or fail with reasons.
5. **Commit** on `loop/<run>` with `[Feature]: <id> <title>`. The repo's own commit hooks are one more gate.
6. A failure goes back to `todo` with the reason in its notes (the next attempt reads them). After `maxAttempts` (3) the task is **blocked**: its leftovers are stashed and you are notified.

### Two tasks at once

By default the loop works on **two tasks at the same time** (`maxParallel`). A task only starts when everything it depends on is done, so the tasks running side by side never wait on each other. Each one works in its own git worktree under `.loop/worktrees/`, never in your checkout; `node_modules` and untracked `.env` files are linked in from the main checkout, so nothing is installed twice.

When a task passes, its commit is cherry-picked onto `loop/<run>`, one task at a time. If another task landed in the meantime, the repo's `check` runs again on the combined code. A conflict or a red check sends the task back to run again on the newest code, and the first two times that does not use up an attempt.

In the monitor, **ready** tasks (everything they need is done) are the ones a free slot can take. Hover any task on the map for **Run now** (straight into a free slot, or *Run now instead of FE-09*, which stops that one; it keeps its work and runs again later), **Do next**, **Pause** or **Stop**. The same from a terminal or the phone: `loop-kit now FE-11 --instead-of FE-09`, or `now FE-11 instead of FE-09` in ntfy. Set `maxParallel` to `1` for the old behaviour: one task at a time, in the checkout itself.

When only questions and blocked tasks are left, the loop **waits** (polling every 30 s) instead of exiting, so an answer from your phone resumes it. Auth or credit errors stop the loop at once without using up attempts; rate limits back off.

## Answering from your phone

**Straight from the ntfy app.** Type a reply in the same topic the notifications come in, and the loop runs it and answers there (the monitor polls the topic every 10 s). Blocked tasks come with Retry / Skip buttons, the plan on hold with Start now / Don't start.

| You type in ntfy | It does |
|---|---|
| `FE-04 show the refund line under the total` | answers FE-04's question (or saves a hint for FE-04) |
| anything, when only one question is open | answers that question |
| `status` | replies with the status |
| `go` / `stop` | starts the plan on hold / stops the loop |
| `pause` / `resume` [ID] · `retry ID` · `skip ID` · `next ID` | the same as the commands |
| `now FE-11` / `now FE-11 instead of FE-09` | runs FE-11 in a free slot, or in place of FE-09 |
| `note always use the sandbox store` | a note every future worker reads |

Your topic name is the password for this, so keep it private.

**Or through the desk**, a Claude Code Remote Control session, when you want to ask questions in plain language:

![Answering from the phone](docs/diagrams/phone-answer.png)

| You say to the desk | It runs |
|---|---|
| "status?" | `loop-kit status` |
| "FE-04: show the refund line under the total" | `loop-kit answer FE-04 "..."` |
| "always use the sandbox store" | `loop-kit note "..."` (every future worker reads it) |
| "BE-09 is not needed" | `loop-kit skip BE-09` |
| "try BE-07 again" | `loop-kit retry BE-07` |
| "go" / "theek hai" (while the plan is on hold) | `loop-kit approve` |
| "stop" | `loop-kit stop` (during the hold this cancels the plan) |

## Commands

```
loop-kit setup | doctor [--checks]
loop-kit init [dir] | detect <repo...> | validate | start [--background] [--hold <min>] [--once] | status [--json]
loop-kit monitor | desk [--new-window]
loop-kit answer <ID> "<answer>" | note "<text>" | skip <ID> | retry <ID> | next <ID> | now <ID> [--instead-of <ID>] | stop-task <ID>
loop-kit pause [ID] | resume [ID] | approve | stop | notify-test
```

## Configuration (`loop.config.json`)

| Key | Default | Meaning |
|---|---|---|
| `run` | (required) | kebab-case name; the branch is `loop/<run>` |
| `repos.<name>.path` / `.check` / `.method` | (required) / (required) / `none` | repo folder relative to the workspace, the command that must stay green, and a hint: `pstack`, `superpowers` or `none` |
| `budget.perTaskUsd` / `perRunUsd` | 3 / 50 | `--max-budget-usd` per agent call; the loop stops when the run total is reached |
| `maxAttempts` | 3 | failed attempts before a task is blocked |
| `maxParallel` | 2 | tasks worked on at the same time, each in its own worktree; `1` works in the checkout, one task at a time |
| `repos.<name>.worktreeLinks` | `["node_modules"]` | folders linked from the main checkout into each worktree (untracked `.env*` files are always linked). Add nested ones for monorepos, e.g. `"apps/web/node_modules"` |
| `repos.<name>.worktreeSetup` | none | a command run once in each new worktree, when links are not enough (e.g. `npm ci`) |
| `commitMessage` | `[Feature]: {id} {title}` | must satisfy your repos' commit hooks |
| `permissionMode` | `auto` | Claude Code permission mode for agents |
| `model` | Claude Code default | model for agents |
| `useApiKey` | `false` | agents use your logged-in subscription; `true` keeps `ANTHROPIC_API_KEY` |
| `agentTimeoutMin` / `verifyTimeoutMin` | 45 / 20 | kill limits |
| `pollSec`, `backoffSec`, `stallMin` | 30, 120, 10 | waiting poll, rate-limit backoff, watchdog stall alarm |
| `holdMin` | 10 | default hold for `start --hold` (plan on the phone first, silence = go) |
| `budget.tokens` | none | optional token cap for the run; the loop stops when it is reached |
| `usageProbeMin` | 10 | the monitor shows your Claude plan usage (5-hour and weekly). Agents report it with every call; when none ran for this many minutes the monitor checks with one tiny haiku call. `0` turns the check off |
| `preflight` | `[]` | extra commands that must pass before start (for example a token check) |
| `notifyOn` | plan-ready, needs-human, blocked, waiting, finished, stopped, stalled, died, started | which events reach your phone |
| `monitorPort` | 4400 | local monitor port |

Your notifier lives in `~/.config/loop-kit/config.json` (owner-only), never in a repo.

## Safety

- Agents get loop-only settings through `--settings`: a hook that logs events and blocks `git push` in any spelling, plus a deny rule. Your normal Claude Code sessions are untouched.
- The loop only touches its own branch, and it refuses to start on a repo with uncommitted changes it didn't make.
- Notifications carry task ids, titles and questions, never code or secrets.
- Budget limits apply per agent call and per run.

## Develop

```sh
npm test                 # node:test, no dependencies
LOOP_KIT_HOME=$PWD/plugin loop-kit help    # run the CLI from a clone
```

MIT licensed.
