import { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import { registerPiConfigTools, type PiConfigToolDeps } from '../pi-config/tools.js';
import { PiSessionManager } from '../rpc/session-manager.js';
import { registerAgentTools } from '../tools/agent-tools.js';
import { registerWebConfigTools, WebConfigStore } from '../web/config.js';
import { createLogger, sdkStderrLogger, type Logger } from './logger.js';
import { okResult } from './responses.js';

export const SERVER_INSTRUCTIONS = [
  'agent-pi runs local Pi coding sessions inside a workspace jail.',
  'Call pi_health_check once per session before the first delegation.',
  'Delegate implementation with agent_start_session (do not paste file contents into task; Pi reads and edits files itself).',
  'When status is awaiting_user_input, ask the user and resume with agent_submit_user_reply using userPrompt.requestId.',
  'When status is needs_advice, diagnose adviceRequest and resume with agent_submit_advice using adviceRequest.requestId.',
  'When status is completed, verify modifiedFiles, send follow-ups with agent_send_message, or close with agent_cancel_session.',
].join(' ');

export interface CreateMcpServerDeps extends PiConfigToolDeps {
  logger?: Logger;
  webConfig?: WebConfigStore;
  sessions?: PiSessionManager;
}

export function createMcpServer(deps: CreateMcpServerDeps = {}): McpServer {
  const logger = deps.logger ?? createLogger();
  const webConfig = deps.webConfig ?? new WebConfigStore();
  const sessions =
    deps.sessions ??
    new PiSessionManager({
      logger,
      webConfigPath: webConfig.filePath,
      piBin: deps.piBin,
      agentDir: deps.agentDir,
    });
  const server = new McpServer(
    { name: 'agent-pi', version: '0.1.0' },
    { logger: sdkStderrLogger(logger), instructions: SERVER_INSTRUCTIONS },
  );

  server.registerTool(
    'agent_pi_ping',
    {
      title: 'Ping',
      description: 'Confirm that the agent-pi MCP server is running.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false, destructiveHint: false },
    },
    async () => okResult({ ok: true, name: 'agent-pi', version: '0.1.0' }),
  );

  registerPiConfigTools(server, { ...deps, logger });
  registerWebConfigTools(server, webConfig, logger);
  registerAgentTools(server, sessions, logger);

  const closeServer = server.close.bind(server);
  server.close = async () => {
    await sessions.closeAll();
    await closeServer();
  };
  return server;
}
