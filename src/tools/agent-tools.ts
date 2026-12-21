import type { McpServer, ServerContext } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { Logger } from '../mcp/logger.js';
import { AppError, errorResult, okResult } from '../mcp/responses.js';
import type { TurnProgressCallback } from '../rpc/process.js';
import type { BlockingUiMethod } from '../rpc/protocol.js';
import { SESSION_STATUSES, type PiSessionManager, type SubmitReplyParams } from '../rpc/session-manager.js';

const PROGRESS_HEARTBEAT_MS = 15_000;

const shellModeSchema = z.enum(['disabled', 'readonly', 'workspace']);

const attachmentSchema = z.object({
  mimeType: z
    .string()
    .min(1)
    .refine((value) => value.toLowerCase().startsWith('image/'), 'mimeType must be an image type'),
  data: z.string().min(1).describe('Base64-encoded image bytes.'),
  name: z.string().min(1).optional(),
});

const modelSchema = z.object({
  provider: z.string(),
  modelId: z.string(),
});

const usageSchema = z.object({
  inputTokens: z.number().nonnegative().optional(),
  outputTokens: z.number().nonnegative().optional(),
  cacheReadTokens: z.number().nonnegative().optional(),
  cacheWriteTokens: z.number().nonnegative().optional(),
  totalTokens: z.number().nonnegative().optional(),
});

const userPromptSchema = z.object({
  requestId: z.string(),
  method: z.enum(['select', 'confirm', 'input', 'editor']),
  title: z.string().optional(),
  message: z.string().optional(),
  options: z.array(z.string()).optional(),
});

const recentToolCallSchema = z.object({
  toolName: z.string(),
  inputSummary: z.string().optional(),
  isError: z.boolean().optional(),
  error: z.string().optional(),
});

const adviceRequestSchema = z.object({
  requestId: z.string(),
  trigger: z.enum(['model_request', 'stuck_loop']),
  question: z.string(),
  whatTried: z.string().optional(),
  error: z.string().optional(),
  relevantFiles: z.array(z.string()).optional(),
  recentToolCalls: z.array(recentToolCallSchema).optional(),
  diff: z.string().optional(),
  diffTruncated: z.boolean().optional(),
});

export const sessionTurnOutputSchema = z.object({
  sessionId: z.string(),
  status: z.enum(SESSION_STATUSES),
  workspaceRoot: z.string(),
  model: modelSchema.optional(),
  modifiedFiles: z.array(z.string()),
  toolCallCount: z.number().int().nonnegative(),
  summary: z.string().optional(),
  userPrompt: userPromptSchema.optional(),
  adviceRequest: adviceRequestSchema.optional(),
  error: z.string().optional(),
  sandboxedWith: z.enum(['bwrap', 'none']),
  nextAction: z.string(),
  usage: usageSchema.optional(),
});

const sessionListOutputSchema = z.object({
  sessions: z.array(sessionTurnOutputSchema),
});

const YES_REPLIES = new Set(['yes', 'y', 'true']);
const NO_REPLIES = new Set(['no', 'n', 'false']);

export function registerAgentTools(server: McpServer, sessions: PiSessionManager, logger?: Logger): void {
  server.registerTool(
    'agent_start_session',
    {
      title: 'Start Pi session',
      description:
        'Spawn a jailed Pi coding session in workspaceRoot and run task until the agent finishes, asks a question, or requests advice. The Pi process stays alive. awaiting_user_input means call agent_submit_user_reply. needs_advice means call agent_submit_advice. Do not paste source files into task; Pi reads the workspace itself.',
      inputSchema: z.object({
        task: z.string().min(1).describe('What Pi should implement or investigate.'),
        workspaceRoot: z
          .string()
          .min(1)
          .optional()
          .describe('Absolute project directory. Defaults to AGENT_PI_WORKSPACE_ROOT or the server working directory. Must stay inside AGENT_PI_WORKSPACE_ROOT when that is set.'),
        provider: z.string().min(1).optional().describe('Pi provider id. Omit to keep Pi\'s configured default model.'),
        modelId: z.string().min(1).optional().describe('Pi model id. Pass with provider to switch models.'),
        workspaceContext: z.string().min(1).optional().describe('Short extra context. Do not paste file contents.'),
        shellMode: shellModeSchema.optional().describe('disabled omits bash. readonly and workspace include bash; the bridge still enforces the shell policy.'),
        enableWeb: z.boolean().optional().describe('When false, web_search and web_fetch are not registered.'),
        attachments: z.array(attachmentSchema).optional().describe('Images forwarded to the local model.'),
        turnTimeoutMs: z.number().int().positive().optional().describe('How long to wait for this turn before returning status failed.'),
        maxAdviceCalls: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe('Advice pauses allowed for this turn. Defaults to AGENT_PI_MAX_ADVICE_CALLS or 3. 0 disables advisor pauses.'),
      }),
      outputSchema: sessionTurnOutputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args, ctx) => {
      const progress = createTurnProgressReporter(ctx, 'Starting Pi session', logger);
      try {
        const output = await sessions.startSession({
          task: args.task,
          workspaceRoot: resolveDefaultWorkspaceRoot(args.workspaceRoot),
          provider: args.provider,
          modelId: args.modelId,
          workspaceContext: args.workspaceContext,
          shellMode: args.shellMode,
          enableWeb: args.enableWeb,
          images: args.attachments?.map((attachment) => ({ data: attachment.data, mimeType: attachment.mimeType })),
          turnTimeoutMs: args.turnTimeoutMs,
          maxAdviceCalls: args.maxAdviceCalls,
          onProgress: progress.onProgress,
        });
        return okResult(output);
      } catch (error) {
        return errorResult(error, logger);
      } finally {
        progress.stop();
      }
    },
  );

  server.registerTool(
    'agent_submit_user_reply',
    {
      title: 'Reply to Pi',
      description:
        'Answer the pending Pi question and wait until the next question or until the turn finishes. select, input, and editor take reply. confirm takes confirmed, or reply "yes"/"true"/"no"/"false". Pass cancelled to dismiss the dialog.',
      inputSchema: z.object({
        sessionId: z.string().min(1),
        requestId: z.string().min(1).describe('userPrompt.requestId from the paused session.'),
        reply: z.string().optional().describe('Selected option or typed answer. For confirm, "yes"/"true" or "no"/"false".'),
        confirmed: z.boolean().optional().describe('Approval result for a confirm dialog.'),
        cancelled: z.boolean().optional().describe('Dismiss the dialog without an answer.'),
      }),
      outputSchema: sessionTurnOutputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args, ctx) => {
      const progress = createTurnProgressReporter(ctx, 'Resuming Pi session after user reply', logger);
      try {
        const current = await sessions.getSession(args.sessionId);
        if (current.userPrompt === undefined) {
          throw new AppError('INVALID_STATE', 'Session is not waiting for a user reply.', { status: current.status });
        }
        if (current.userPrompt.requestId !== args.requestId) {
          throw new AppError('VALIDATION_ERROR', 'requestId does not match the pending question.', {
            requestId: args.requestId,
            expected: current.userPrompt.requestId,
          });
        }
        const reply = extensionReply(current.userPrompt.method, args);
        return okResult(await sessions.submitUserReply(args.sessionId, { ...reply, onProgress: progress.onProgress }));
      } catch (error) {
        return errorResult(error, logger);
      } finally {
        progress.stop();
      }
    },
  );

  server.registerTool(
    'agent_submit_advice',
    {
      title: 'Advise Pi',
      description:
        'Answer a needs_advice pause with technical guidance and wait until Pi finishes, asks a question, or requests advice again. advice is the guidance for the local model. Pass cancelled to dismiss the pause without guidance.',
      inputSchema: z.object({
        sessionId: z.string().min(1),
        requestId: z.string().min(1).describe('adviceRequest.requestId from the paused session.'),
        advice: z.string().optional().describe('Technical guidance for the local model: what is wrong, what to do next, and what to stop doing.'),
        cancelled: z.boolean().optional().describe('Dismiss the advice pause without guidance.'),
      }),
      outputSchema: sessionTurnOutputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args, ctx) => {
      const progress = createTurnProgressReporter(ctx, 'Resuming Pi session with advice', logger);
      try {
        return okResult(
          await sessions.submitAdvice(args.sessionId, {
            requestId: args.requestId,
            advice: args.advice,
            cancelled: args.cancelled,
            onProgress: progress.onProgress,
          }),
        );
      } catch (error) {
        return errorResult(error, logger);
      } finally {
        progress.stop();
      }
    },
  );

  server.registerTool(
    'agent_send_message',
    {
      title: 'Message Pi session',
      description:
        'Send a follow-up instruction to a completed Pi session and wait for the next question or completion. The session keeps its local context, so send only the review note or the next step.',
      inputSchema: z.object({
        sessionId: z.string().min(1),
        message: z.string().min(1),
        attachments: z.array(attachmentSchema).optional().describe('Images forwarded with this follow-up prompt.'),
      }),
      outputSchema: sessionTurnOutputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async (args, ctx) => {
      const progress = createTurnProgressReporter(ctx, 'Sending follow-up to Pi session', logger);
      try {
        return okResult(
          await sessions.sendMessage(args.sessionId, {
            message: args.message,
            images: args.attachments?.map((attachment) => ({ data: attachment.data, mimeType: attachment.mimeType })),
            onProgress: progress.onProgress,
          }),
        );
      } catch (error) {
        return errorResult(error, logger);
      } finally {
        progress.stop();
      }
    },
  );

  server.registerTool(
    'agent_get_session',
    {
      title: 'Get Pi session',
      description: 'Return one Pi session, including modified files, the pending question, the latest summary, and token usage.',
      inputSchema: z.object({
        sessionId: z.string().min(1),
      }),
      outputSchema: sessionTurnOutputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async (args) => {
      try {
        return okResult(await sessions.getSession(args.sessionId));
      } catch (error) {
        return errorResult(error, logger);
      }
    },
  );

  server.registerTool(
    'agent_list_sessions',
    {
      title: 'List Pi sessions',
      description: 'List Pi sessions tracked by this server. Filter with status when you only want paused, needs_advice, completed, failed, or cancelled sessions.',
      inputSchema: z.object({
        status: z.enum(SESSION_STATUSES).optional(),
      }),
      outputSchema: sessionListOutputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async (args) => {
      try {
        const listed = await sessions.listSessions(args.status === undefined ? undefined : { status: args.status });
        return okResult({ sessions: listed });
      } catch (error) {
        return errorResult(error, logger);
      }
    },
  );

  server.registerTool(
    'agent_cancel_session',
    {
      title: 'Cancel Pi session',
      description: 'Abort the current Pi turn and terminate that session\'s subprocess.',
      inputSchema: z.object({
        sessionId: z.string().min(1),
      }),
      outputSchema: sessionTurnOutputSchema,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        return okResult(await sessions.cancelSession(args.sessionId));
      } catch (error) {
        return errorResult(error, logger);
      }
    },
  );
}

export function extensionReply(
  method: BlockingUiMethod,
  input: { requestId: string; reply?: string; confirmed?: boolean; cancelled?: boolean },
): SubmitReplyParams {
  if (input.cancelled === true) return { requestId: input.requestId, cancelled: true };
  if (method === 'confirm') {
    if (typeof input.confirmed === 'boolean') return { requestId: input.requestId, confirmed: input.confirmed };
    if (typeof input.reply === 'string') {
      const normalized = input.reply.trim().toLowerCase();
      if (YES_REPLIES.has(normalized)) return { requestId: input.requestId, confirmed: true };
      if (NO_REPLIES.has(normalized)) return { requestId: input.requestId, confirmed: false };
    }
    throw new AppError('VALIDATION_ERROR', 'Confirm replies need confirmed, or reply "yes"/"true" or "no"/"false".');
  }
  if (input.reply === undefined || input.reply.trim() === '') {
    throw new AppError('VALIDATION_ERROR', 'reply is required for this question.');
  }
  return { requestId: input.requestId, value: input.reply };
}

function resolveDefaultWorkspaceRoot(requested: string | undefined): string {
  if (requested !== undefined && requested.trim() !== '') return requested;
  const configured = process.env.AGENT_PI_WORKSPACE_ROOT;
  if (configured !== undefined && configured.trim() !== '') return configured;
  return process.cwd();
}

function createTurnProgressReporter(
  ctx: ServerContext,
  initialMessage: string,
  logger?: Logger,
): { onProgress?: TurnProgressCallback; stop: () => void } {
  const progressToken = ctx.mcpReq._meta?.progressToken;
  if (progressToken === undefined) return { stop: () => undefined };

  let stopped = false;
  let step = 0;
  let lastMessage = initialMessage;

  const send = (message: string): void => {
    if (stopped || ctx.mcpReq.signal.aborted) return;
    step += 1;
    lastMessage = message;
    void ctx.mcpReq
      .notify({
        method: 'notifications/progress',
        params: { progressToken, progress: step, message },
      })
      .catch((error: unknown) => {
        logger?.debug('progress notification failed', {
          message: error instanceof Error ? error.message : String(error),
        });
      });
  };

  send(initialMessage);

  const heartbeat = setInterval(() => {
    send(`Pi still running (${lastMessage})`);
  }, PROGRESS_HEARTBEAT_MS);
  heartbeat.unref();

  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    clearInterval(heartbeat);
    ctx.mcpReq.signal.removeEventListener('abort', stop);
  };
  ctx.mcpReq.signal.addEventListener('abort', stop, { once: true });

  return {
    onProgress: (event) => {
      send(event.message);
    },
    stop,
  };
}
