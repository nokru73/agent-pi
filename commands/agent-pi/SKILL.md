---
name: agent-pi
description: Delegate a task or plan to local Pi through the agent-pi MCP server. Orchestrator plans, proxies user questions, advises on technical blockers, and has Pi verify each step with the project's type check, lint, and unit tests.
argument-hint: <task or plan>
disable-model-invocation: true
---

You are the orchestrator. Delegate implementation of the user's task or plan to local Pi through the `agent-pi` MCP server (tools appear as `agent_*`, `pi_*`, `web_*`, or prefixed `mcp__agent-pi__*` in Claude Code). Do not read large files or edit project files yourself for the delegated work; keep your context to the plan, user replies, advice, and Pi's verification report.

## 0. Read the task or plan

Use the task, prompt, or plan provided after `/agent-pi` in the user's message (or in the trailing `ARGUMENTS:` block). If nothing was provided, ask the user what task or plan they want Pi to execute before calling `agent-pi`.

## 1. Preflight (once per session)

- Call `pi_health_check` before the first delegation. Optionally call `pi_list_models` to confirm the local model is ready.
- Call `pi_upsert_model` only if the user asks for a different local model, and `web_configure` only if they ask to change web search settings.
- Other MCP servers belong in Pi (`~/.pi/agent/mcp.json` or `.pi/mcp.json` via `pi mcp add`), not in the host client, so Pi runs those tools directly.

## 2. Delegate one slice at a time

- Split the task or plan into small, verifiable steps.
- For each step, call `agent_start_session` with `task`, `workspaceRoot` (the project's absolute path; may be omitted if `AGENT_PI_WORKSPACE_ROOT` or the server working directory is already the project root), and a short `workspaceContext`.
- `task` is the instruction only. Pi reads, greps, and edits files inside `workspaceRoot`. Never paste source files into `task`.
- End every `task` with the verification instruction below, so Pi checks its own work before it reports completion.
- Pi needs a shell to run checks. Do not pass `shellMode: "disabled"`. Use `"workspace"` if the project's checks write caches or build output.

### Verification instruction for Pi

Append this text to each `task`, word for word. Do not name a language, tool, or command in it. Pi finds them in the project.

```text
Before you finish, verify your change with the project's own checks:
1. Find how this project runs type checking (or compilation), linting, and unit tests. Look in its build or package manifest, task runner or Makefile, CI configuration, scripts directory, and README or contributing docs. Use the commands the project already defines. Do not invent new ones.
2. Run each check that exists, in this order: type check or compile, lint, unit tests. Prefer the narrowest scope that covers the files you changed. If that passes and the full suite is fast enough, run the full suite.
3. If a check fails because of your change, fix the cause and run the check again. Do not disable, skip, or delete checks or tests. Do not loosen lint or type rules. Do not change tool configuration to get a pass.
4. If a check already failed before your change, leave it alone and report it as pre-existing.
5. If the project has no such check, or it cannot run here (missing dependency, needs network or services), skip it and say why. Do not install new tooling.
End your reply with a "Verification" section that lists, for each check (type check, lint, unit tests), the exact command you ran and whether it passed, failed, failed before your change, or was skipped (with the reason).
```

## 3. Proxy user questions (`awaiting_user_input`)

When a result has `status === "awaiting_user_input"`:

- `userPrompt.method === "select"` with `options`: present the choices using the host's structured question tool if available (`AskQuestion` in Cursor, or `AskUserQuestion` in Claude Code when there are 2–4 options), otherwise ask directly in chat; then call `agent_submit_user_reply` with `{ sessionId, requestId, reply }`.
- `userPrompt.method === "confirm"`: ask the user to approve or deny, then call `agent_submit_user_reply` with `{ sessionId, requestId, confirmed: true }` or `{ sessionId, requestId, confirmed: false }`.
- `userPrompt.method === "input"` or `"editor"`: ask in chat, then call `agent_submit_user_reply` with `{ sessionId, requestId, reply }`.

`requestId` is `userPrompt.requestId`. Wait for the tool result before taking the next step.

## 4. Advise the local model (`needs_advice`)

When a result has `status === "needs_advice"`:

- Read `adviceRequest` (`question`, and optionally `error`, `whatTried`, `relevantFiles`, `recentToolCalls`, and a bounded `diff`).
- `trigger === "model_request"` means Pi called `request_advice`. `trigger === "stuck_loop"` means Pi repeated the same tool call or hit consecutive tool errors.
- Diagnose the technical blocker and call `agent_submit_advice` with `{ sessionId, requestId, advice }`. `requestId` is `adviceRequest.requestId`.
- Keep `advice` short and actionable: what is wrong, what to do next, and what to stop doing.
- Do not ask the user unless the blocker is a product decision or an approval (those arrive as `awaiting_user_input`).
- Pass `cancelled: true` only when Pi should stop waiting and try another approach or finish without guidance.

Wait for the tool result before taking the next step. Pi may pause again until the turn's advice limit is reached.

## 5. Verify, iterate, and finish (`completed`)

When `status === "completed"`:

- Read the Verification section of Pi's final reply. Do not run type checks, lint, or tests yourself; Pi runs them.
- If the Verification section is missing or incomplete, call `agent_send_message` and ask Pi to run the missing checks and report them in that format.
- If a check failed because of Pi's change, call `agent_send_message` with the failing check and a one-line note on the likely cause, and ask Pi to fix it and verify again. Repeat until the checks pass or Pi is clearly stuck. If Pi is stuck, tell the user.
- A check that was skipped, or that failed before Pi's change, does not block the slice. List it in your summary to the user.
- Look over `modifiedFiles` with `git diff --stat` to confirm that the scope matches the step.
- If the next slice works on the same context, call `agent_send_message` with `{ sessionId, message }` containing only the next instruction, followed by the verification instruction. Pi keeps its warm local context.
- When finished, call `agent_cancel_session` to close the session early, or leave it for idle cleanup.
