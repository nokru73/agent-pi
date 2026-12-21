import { createLogger, type Logger } from './logger.js';

export const ERROR_CODES = [
  'VALIDATION_ERROR',
  'NOT_FOUND',
  'CONFLICT',
  'INVALID_STATE',
  'PI_UNAVAILABLE',
  'PI_RPC_ERROR',
  'INTERNAL_ERROR',
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly details?: unknown;

  constructor(code: ErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.details = details;
  }
}

export interface TextContent {
  type: 'text';
  text: string;
}

export interface OkResult<T> {
  [key: string]: unknown;
  content: [TextContent];
  structuredContent: T;
}

export interface ErrorBody {
  code: ErrorCode;
  message: string;
  details?: unknown;
}

export interface ErrorResult {
  [key: string]: unknown;
  isError: true;
  content: [TextContent];
  structuredContent: { error: ErrorBody };
}

export function okResult<T>(data: T): OkResult<T> {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    structuredContent: data,
  };
}

function errorBody(error: unknown): { body: ErrorBody; stack?: string } {
  if (error instanceof AppError) {
    const body: ErrorBody = { code: error.code, message: error.message };
    if (error.details !== undefined) body.details = error.details;
    return { body, stack: error.stack };
  }

  const message = error instanceof Error && error.message.length > 0 ? error.message : 'Internal error';
  return {
    body: { code: 'INTERNAL_ERROR', message },
    stack: error instanceof Error ? error.stack : undefined,
  };
}

/** Tool error payload. Stack traces are written to stderr and omitted from the result. */
export function errorResult(error: unknown, logger: Logger = createLogger()): ErrorResult {
  const { body, stack } = errorBody(error);
  const meta: Record<string, unknown> = { code: body.code };
  if (stack !== undefined) meta.stack = stack;
  if (body.details !== undefined) meta.details = body.details;
  logger.error(body.message, meta);

  const structuredContent = { error: body };
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify(structuredContent, null, 2) }],
    structuredContent,
  };
}
