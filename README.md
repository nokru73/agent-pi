# agent-pi

`agent-pi` is a stdio MCP server that lets **Cursor** or **Claude Code CLI** plan and review while [Pi](https://pi.dev) (`@earendil-works/pi-coding-agent` 1.9.x) does the implementation on a local model. Pi reads, edits, searches, and runs tools inside a locked workspace. When Pi needs a human decision, `ask_user` pauses the live session and the host asks you in chat. When Pi is stuck on a technical problem, it pauses with `needs_advice` and the host model answers through `agent_submit_advice` without stopping the Pi process.

## Installation

You need Node.js 22.19 or newer, which both Pi and `agent-pi` require.

Install Pi:

```bash
curl -fsSL https://pi.dev/install.sh | sh
```

The installer places `pi` on your PATH, often at `~/.local/bin/pi`. Alternatively:

```bash
npm install -g --ignore-scripts @earendil-works/pi-coding-agent
```

Then install `agent-pi`:

```bash
npm install -g agent-pi
pi --version
```

`pi --version` should report 1.9.x.

Point Pi at your local model. Config lives in `~/.pi/agent/models.json`. After `agent-pi` is connected in Cursor or Claude Code, the agent can call `pi_upsert_model` with:

| Field | Purpose |
| --- | --- |
| `providerId`, `modelId` | Names Pi will use, for example `qwen` / `qwen` |
| `url` | Base URL of the local server, such as `http://127.0.0.1:47831/v1` |
| `protocol` | `openai` or `anthropic` |
| `apiKey` | Key the local server expects; omitted from tool results |
| `supportsVision`, `contextWindow`, `maxTokens` | Optional model limits |

`pi_list_models` prints the saved providers with API keys redacted. `pi_health_check` confirms the binary, version, and model file.

Optional: install `bwrap` (bubblewrap). With `AGENT_PI_SANDBOX=auto`, `agent-pi` wraps Pi in `bwrap` when the binary and user namespaces work, so the kernel only allows writes in the workspace and Pi's agent directory. Set `AGENT_PI_SANDBOX=none` to skip that wrapper. The bridge still refuses paths outside the workspace either way.

## Connect to Cursor or Claude Code

From the project you want Pi to edit, run:

```bash
agent-pi install cursor          # writes .cursor/mcp.json and .cursor/skills/agent-pi
agent-pi install claude          # writes .mcp.json and .claude/skills/agent-pi
```

Each command registers the `agent-pi` MCP server, pointing at the installed package, the Node.js running the command, and the `pi` found on your PATH. It also installs the [`/agent-pi` command](#agent-pi-command). Existing servers and settings in those files are kept. If you run it again, it updates the entry in place.

| Option | Effect |
| --- | --- |
| `--scope project` | Default. Only this project, in files inside the project. |
| `--scope user` | Every project: `~/.cursor/mcp.json` (with `${workspaceFolder}` as the workspace root), or Claude Code's user config via `claude mcp add-json`. Skills go to `~/.cursor/skills/` or `~/.claude/skills/`. |
| `--scope local` | Claude Code only: this project, stored in Claude Code's private config instead of the repo. |
| `--allow-tools` | Claude Code only: pre-approves `mcp__agent-pi__*` (and the project `.mcp.json` server) in `.claude/settings.local.json`, or in `~/.claude/settings.json` with `--scope user`. |
| `--workspace <dir>` | Connect another project instead of the current directory. |
| `--pi-bin <path>`, `--node <path>` | Override the detected Pi and Node.js binaries. If you manage Node.js with a version manager, rerun `install` after switching versions. |
| `--shell-mode <mode>`, `--sandbox <mode>` | Set `AGENT_PI_SHELL_MODE` and `AGENT_PI_SANDBOX`. |
| `--no-skill` | Skip installing the `/agent-pi` command. |
| `--dry-run` | Print what would change and write nothing. |

Without a global install, `npx agent-pi install cursor` works too. The client then starts the server with `npx -y agent-pi`, because npx's cache is not a stable path.

`agent-pi uninstall <cursor|claude>` with the same `--scope` removes the server, the permission, and the skill again. Reload Cursor or restart Claude Code after either command. `agent-pi --help` lists all options.

The sections below describe the same configuration for setting it up by hand.

## `/agent-pi` Command

Delegation is triggered explicitly with the `/agent-pi` slash command in both **Cursor** and **Claude Code CLI**—normal prompts stay unaffected unless you prefix them with `/agent-pi`:

```text
/agent-pi Add pagination to GET /items and cover edge cases with tests
```

The command lives in [`commands/agent-pi/SKILL.md`](commands/agent-pi/SKILL.md) with `disable-model-invocation: true`, so neither Cursor nor Claude Code auto-invokes it.

`agent-pi install` copies it for you. To install it by hand, globally (available in every project) or per project:

```bash
# Claude Code CLI (user-wide — also discovered by Cursor)
mkdir -p ~/.claude/skills
cp -r "$(npm root -g)/agent-pi/commands/agent-pi" ~/.claude/skills/

# Cursor (user-wide, if you want a Cursor-specific copy)
mkdir -p ~/.cursor/skills
cp -r "$(npm root -g)/agent-pi/commands/agent-pi" ~/.cursor/skills/
```

For a single repository instead of user-wide, copy that `commands/agent-pi` directory into `.claude/skills/` and/or `.cursor/skills/` in that project. (Cursor also reads `.claude/skills/` and `~/.claude/skills/`, so a single copy in `.claude/skills/agent-pi/` works for both tools.)

> **Do not** install `/agent-pi` in `.agents/skills/` or `~/.agents/skills/`. Pi loads skills from those directories, and `/agent-pi` is for the orchestrator (Cursor / Claude Code), not for Pi.

### Pi Coding Skills and MCP Servers

Pi loads its own skills at startup and puts only each skill's name, description, and path into the local prompt. Put coding skills you want the local model to follow in one of these directories:

- `~/.pi/agent/skills/`
- `~/.agents/skills/`
- `.pi/skills/` in the workspace
- `.agents/skills/` in the workspace or a parent directory, up to the git root

Each skill is a directory that contains `SKILL.md`. Pi discovers them while it is implementing, so those instructions stay on the local model.

Other MCP servers belong in Pi as well. Add them with `pi mcp add`, which writes `~/.pi/agent/mcp.json`, or `pi mcp add -l` for `.pi/mcp.json` in the project. Pi calls those tools itself during the session.

## Usage in Cursor

`agent-pi install cursor` writes this for you. To set it up by hand, use the package's `dist/index.js` (after a global install it is `$(npm root -g)/agent-pi/dist/index.js`). In the project you want Pi to edit, merge [`examples/cursor-mcp.json`](examples/cursor-mcp.json) into `.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "agent-pi": {
      "command": "node",
      "args": ["/absolute/path/to/agent-pi/dist/index.js"],
      "env": {
        "AGENT_PI_WORKSPACE_ROOT": "/absolute/path/to/your/project",
        "AGENT_PI_PI_BIN": "/absolute/path/to/pi",
        "AGENT_PI_SHELL_MODE": "workspace",
        "AGENT_PI_SANDBOX": "auto",
        "AGENT_PI_LOG_LEVEL": "info"
      }
    }
  }
}
```

Set `AGENT_PI_WORKSPACE_ROOT` to that project's absolute path. Every `agent_start_session` `workspaceRoot` must be that directory or a subdirectory. Reload Cursor after saving the file so it starts the MCP server.

## Usage in Claude Code CLI

`agent-pi install claude` writes this for you. To set it up by hand, use the package's `dist/index.js` (after a global install it is `$(npm root -g)/agent-pi/dist/index.js`).

### Option A: Project-scoped `.mcp.json`

Merge [`examples/claude-mcp.json`](examples/claude-mcp.json) into `.mcp.json` at the root of the project you want Pi to edit:

```json
{
  "mcpServers": {
    "agent-pi": {
      "type": "stdio",
      "command": "node",
      "args": ["/absolute/path/to/agent-pi/dist/index.js"],
      "timeout": 600000,
      "env": {
        "AGENT_PI_WORKSPACE_ROOT": ".",
        "AGENT_PI_PI_BIN": "/absolute/path/to/pi",
        "AGENT_PI_SHELL_MODE": "workspace",
        "AGENT_PI_SANDBOX": "auto",
        "AGENT_PI_LOG_LEVEL": "info"
      }
    }
  }
}
```

`AGENT_PI_WORKSPACE_ROOT: "."` resolves against the project directory Claude Code starts the server in, jailing Pi to that repo. `"timeout": 600000` (10 minutes) matches `agent-pi`'s default turn timeout and keeps long local-model turns from hitting idle timeouts.

### Option B: User-scoped registration via CLI

Register `agent-pi` once across all projects:

```bash
claude mcp add --transport stdio -s user \
  -e AGENT_PI_WORKSPACE_ROOT=. \
  -e AGENT_PI_PI_BIN=/absolute/path/to/pi \
  -e AGENT_PI_SHELL_MODE=workspace \
  -e AGENT_PI_SANDBOX=auto \
  agent-pi -- node /absolute/path/to/agent-pi/dist/index.js
```

### Permissions and approvals in Claude Code

Claude Code exposes the tools as `mcp__agent-pi__<tool>` (for example `mcp__agent-pi__agent_start_session`). To avoid approving every delegation and advice turn, allow the server's tools in `.claude/settings.local.json` (or `~/.claude/settings.json`):

```json
{
  "enabledMcpjsonServers": ["agent-pi"],
  "permissions": {
    "allow": ["mcp__agent-pi__*"]
  }
}
```

Note that Claude Code still requires you to trust a project directory interactively the first time you run `claude` in it before it enables servers from a checked-in `.mcp.json`.

Logs are JSON on stderr; stdout is reserved for MCP. When either client closes `stdin` or terminates the server, `agent-pi` immediately shuts down all active Pi subprocesses.

## Orchestration Flow

When you run `/agent-pi <task or plan>` in Cursor or Claude Code CLI, a turn looks like this:

1. Once per session, the host calls `pi_health_check`. It calls `pi_list_models`, `pi_upsert_model`, or `web_configure` only when you want a different model or search provider.
2. It splits your request into a small step and calls `agent_start_session` with `task`, `workspaceRoot` (optional when `AGENT_PI_WORKSPACE_ROOT` or server `cwd` is the target repo), and a short `workspaceContext`. `task` is the instruction. Pi reads and edits the files in the workspace.
3. If the result is `status: "awaiting_user_input"`, the host shows the question and then calls `agent_submit_user_reply`:
   - `select` with `options`: Cursor's `AskQuestion` tool, Claude Code's `AskUserQuestion` tool (for 2–4 options), or a chat reply, sent as `reply`.
   - `confirm`: your approval, sent as `confirmed: true` or `confirmed: false`.
   - `input` or `editor`: your typed answer, sent as `reply`.
   Use `userPrompt.requestId` as `requestId`.
4. If the result is `status: "needs_advice"`, the host reads `adviceRequest` and calls `agent_submit_advice` with `sessionId`, `adviceRequest.requestId`, and short technical `advice`. It does not ask you unless the blocker is a product decision or an approval. `trigger` is `model_request` when Pi called `request_advice`, or `stuck_loop` when Pi repeated a tool call or hit consecutive tool errors. `diff`, when present, is a bounded git diff of the files Pi changed.
5. Every `task` ends with an instruction to verify the change: Pi finds the project's own type check, lint, and unit test commands and runs them. It then reports each command and its result in a Verification section. The instruction does not depend on the language.
6. When `status` is `completed`, the host reads Pi's Verification section and checks `modifiedFiles` with `git diff --stat`. It does not run the checks itself. Failed checks and further fixes go through `agent_send_message` on the same `sessionId`, so Pi keeps its local context. `agent_cancel_session` closes an idle session early; otherwise idle cleanup closes it after 30 minutes. At most four sessions run at once.

`shellMode` on a session, or `AGENT_PI_SHELL_MODE` for the default:

| Mode | Bash |
| --- | --- |
| `disabled` | Omitted. Pi still has read, edit, write, grep, find, and ls. |
| `readonly` | Read-only commands such as `git status`, `git diff`, and test runners. |
| `workspace` | Commands that stay inside the workspace. Destructive commands such as `rm -rf` wait for your confirmation. |

Web search inside Pi uses `web_search` and `web_fetch` (DuckDuckGo by default). `web_configure` switches the provider to `duckduckgo`, `searxng`, `tavily`, or `brave`. Fetch refuses private and local addresses.

### MCP tools

| Tool | Use |
| --- | --- |
| `agent_pi_ping` | Check that the server is up. |
| `pi_health_check` | Check the `pi` binary, version, and `models.json`. |
| `pi_list_models` | List configured models. API keys are redacted. |
| `pi_upsert_model` | Add or update a local model. |
| `web_configure`, `web_get_config` | Change or read web search settings. The API key is redacted. |
| `agent_start_session` | Run one task in a jailed Pi session (`workspaceRoot` defaults to `AGENT_PI_WORKSPACE_ROOT` or server `cwd`). |
| `agent_submit_user_reply` | Answer the pending `ask_user` or confirm dialog. |
| `agent_submit_advice` | Answer a `needs_advice` pause and resume the same Pi process. |
| `agent_send_message` | Send a follow-up to a completed session. |
| `agent_get_session`, `agent_list_sessions` | Inspect one session or list them. |
| `agent_cancel_session` | Abort the session and stop its Pi process. |

### Environment

| Variable | Default | Role |
| --- | --- | --- |
| `AGENT_PI_WORKSPACE_ROOT` | unset | When set, every session workspace must stay inside this directory (also used as default `workspaceRoot`). |
| `AGENT_PI_PI_BIN` | `pi` on `PATH`, then `~/.local/bin/pi` | Pi executable. |
| `AGENT_PI_PI_AGENT_DIR` | `~/.pi/agent` | Pi config directory (`models.json`, skills, MCP). |
| `AGENT_PI_STATE_DIR` | `~/.local/state/agent-pi` | Web search config for `agent-pi`. |
| `AGENT_PI_SHELL_MODE` | `workspace` | Default bash policy: `disabled`, `readonly`, or `workspace`. |
| `AGENT_PI_SANDBOX` | `auto` | `auto`, `bwrap`, or `none`. |
| `AGENT_PI_LOG_LEVEL` | `info` | `debug`, `info`, `warn`, or `error`. Written to stderr. |
| `AGENT_PI_MAX_ADVICE_CALLS` | `3` | Advice pauses allowed per Pi turn. `0` disables them. A session can override this with `maxAdviceCalls`. |
| `AGENT_PI_STUCK_REPEAT_THRESHOLD` | `3` | Identical tool calls in a row before an automatic `needs_advice` pause. `0` disables this check. |
| `AGENT_PI_STUCK_ERROR_THRESHOLD` | `4` | Consecutive tool errors before an automatic `needs_advice` pause. `0` disables this check. |

## Development

```bash
git clone https://github.com/nokru73/agent-pi.git
cd agent-pi
npm install
npm run build
npm test        # uses a fake Pi; does not call a model
npm link        # optional: puts your local build on PATH as agent-pi
```

## License

[MIT](LICENSE)
