import type { SdkLogger } from '@modelcontextprotocol/server';

export const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;

export type LogLevel = (typeof LOG_LEVELS)[number];

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

export interface Logger {
  debug(msg: string, meta?: Record<string, unknown>): void;
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
}

export interface LoggerOptions {
  level?: LogLevel;
  stream?: NodeJS.WritableStream;
}

function parseLevel(value: string | undefined): LogLevel {
  if (value !== undefined && (LOG_LEVELS as readonly string[]).includes(value)) {
    return value as LogLevel;
  }
  return 'info';
}

function writeLine(stream: NodeJS.WritableStream, entry: Record<string, unknown>): void {
  let line: string;
  try {
    line = JSON.stringify(entry);
  } catch {
    line = JSON.stringify({
      ts: entry.ts,
      level: entry.level,
      msg: entry.msg,
      meta: { unserializable: true },
    });
  }
  stream.write(`${line}\n`);
}

/**
 * One-line JSON logs. Stdio MCP reserves stdout for JSON-RPC, so the default
 * stream is stderr and an explicit stdout stream is rejected.
 */
export function createLogger(options: LoggerOptions = {}): Logger {
  const stream = options.stream ?? process.stderr;
  if (stream === process.stdout) {
    throw new Error('MCP logger refuses to write to stdout');
  }

  const minLevel = options.level ?? parseLevel(process.env.AGENT_PI_LOG_LEVEL);

  const log = (level: LogLevel, msg: string, meta?: Record<string, unknown>): void => {
    if (LEVEL_RANK[level] < LEVEL_RANK[minLevel]) return;
    const entry: { ts: string; level: LogLevel; msg: string; meta?: Record<string, unknown> } = {
      ts: new Date().toISOString(),
      level,
      msg,
    };
    if (meta !== undefined && Object.keys(meta).length > 0) {
      entry.meta = meta;
    }
    writeLine(stream, entry);
  };

  return {
    debug: (msg, meta) => log('debug', msg, meta),
    info: (msg, meta) => log('info', msg, meta),
    warn: (msg, meta) => log('warn', msg, meta),
    error: (msg, meta) => log('error', msg, meta),
  };
}

function formatSdkArgs(args: unknown[]): { msg: string; meta?: Record<string, unknown> } {
  const text: string[] = [];
  const rest: unknown[] = [];
  for (const arg of args) {
    if (typeof arg === 'string') text.push(arg);
    else rest.push(arg);
  }
  const msg = text.join(' ') || 'sdk';
  const only = rest.length === 1 ? rest[0] : undefined;
  if (only !== undefined && typeof only === 'object' && only !== null && !Array.isArray(only)) {
    return { msg, meta: only as Record<string, unknown> };
  }
  if (rest.length > 0) return { msg, meta: { args: rest } };
  return { msg };
}

/** Adapter for `new McpServer(..., { logger })`. SDK diagnostics stay on stderr. */
export function sdkStderrLogger(logger: Logger): SdkLogger {
  return {
    debug: (...args: unknown[]) => {
      const formatted = formatSdkArgs(args);
      logger.debug(formatted.msg, formatted.meta);
    },
    warn: (...args: unknown[]) => {
      const formatted = formatSdkArgs(args);
      logger.warn(formatted.msg, formatted.meta);
    },
  };
}
