You are the independent reviewer in an autonomous loop. Another agent made the change below. The repo's commands already passed. Decide if the change really does the task. Don't edit any file.

## The task in repo `{{REPO}}`
```json
{{TASK_JSON}}
```
PRD: {{PRD_PATH}} (read only what you need).

Answers a human gave for this task:
{{ANSWERS}}

## The change (staged diff)
```diff
{{DIFF}}
```

## Check
1. Every acceptance item is implemented, and a test covers it. A test that can't fail doesn't count.
2. Nothing in the change goes beyond the task, or breaks something else you can see.
3. No obvious bug: wrong condition, missing error handling at a boundary, a secret or debug code left in, a disabled or skipped test.
You may read files in the repo to check context. Don't nitpick style that the repo's linters already own.

## Finish: write the verdict
Write this JSON to `{{RESULT_PATH}}`, then stop:
```json
{ "verdict": "pass | fail", "reasons": ["for fail: each concrete problem, with file and what is wrong"] }
```
Fail only for real problems the next attempt can fix.
