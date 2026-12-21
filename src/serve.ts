import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { createLogger } from './mcp/logger.js';
import { createMcpServer } from './mcp/server.js';
import { PiSessionManager, warmSandboxProbe } from './rpc/session-manager.js';
import { WebConfigStore } from './web/config.js';

const logger = createLogger();
const webConfig = new WebConfigStore();
const sessions = new PiSessionManager({ logger, webConfigPath: webConfig.filePath });
const server = createMcpServer({ logger, webConfig, sessions });
warmSandboxProbe();

let shuttingDown = false;

async function shutdown(reason: NodeJS.Signals | 'EOF' | 'TRANSPORT_CLOSE'): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info('shutting down', { reason });
  try {
    await sessions.closeAll();
    await server.close();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const stack = error instanceof Error ? error.stack : undefined;
    logger.error('shutdown failed', stack === undefined ? { message } : { message, stack });
  } finally {
    process.exit(0);
  }
}

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});
process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});
process.stdin.once('end', () => {
  void shutdown('EOF');
});
process.stdin.once('close', () => {
  void shutdown('EOF');
});

try {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  const previousOnClose = server.server.onclose;
  server.server.onclose = () => {
    previousOnClose?.();
    void shutdown('TRANSPORT_CLOSE');
  };
  logger.info('agent-pi listening', { transport: 'stdio' });
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  const stack = error instanceof Error ? error.stack : undefined;
  logger.error('failed to start', stack === undefined ? { message } : { message, stack });
  process.exit(1);
}
