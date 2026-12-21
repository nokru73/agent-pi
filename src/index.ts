#!/usr/bin/env node
// With no arguments, agent-pi runs the stdio MCP server (what Cursor and Claude Code launch).
// Any argument selects the setup CLI instead, so it never starts the server or touches stdout's MCP stream.
const args = process.argv.slice(2);

if (args.length === 0) {
  await import('./serve.js');
} else {
  const { runCli } = await import('./cli/main.js');
  process.exitCode = await runCli(args);
}
