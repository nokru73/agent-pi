import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { Type } from 'typebox';
import {
  ADVICE_UI_PLACEHOLDER,
  encodeAdvicePrompt,
  type AdviceEnvelope,
  type AdviceTrigger,
  type RecentToolCallSummary,
} from '../rpc/protocol.js';
import { evaluateBashCommand, type ShellMode } from '../security/bash-policy.js';
import { assertWorkspacePath, resolveWorkspaceRoot, type WorkspacePathMode } from '../security/workspace-jail.js';
import { loadWebConfig, loadWebConfigSync } from '../web/config.js';
import { executeWebFetch, formatFetchResult } from '../web/fetch.js';
import { executeWebSearch, formatSearchResults } from '../web/search.js';

const OTHER_OPTION = 'Other (custom reply)';
const CANCELLED_TEXT = 'User cancelled the question without providing an answer.';

const FILE_TOOL_MODES = {
  read: 'read',
  write: 'write',
  edit: 'write',
} as const satisfies Record<string, WorkspacePathMode>;

const SEARCH_TOOLS = new Set(['grep', 'find', 'ls']);

export interface ExtensionUIContext {
  select(title: string, options: string[]): Promise<string | undefined>;
  confirm(title: string, message: string): Promise<boolean>;
  input(title: string, placeholder?: string): Promise<string | undefined>;
  notify(message: string, type?: 'info' | 'warning' | 'error'): void;
}

export interface ExtensionContext {
  ui: ExtensionUIContext;
}

export interface ToolCallEvent {
  type?: string;
  toolCallId: string;
  toolName: string;
  input: Record<string, unknown>;
}

export interface ToolExecutionEndEvent {
  type?: string;
  toolCallId: string;
  toolName: string;
  isError: boolean;
  result?: unknown;
}

export type BridgeEvent = ToolCallEvent | ToolExecutionEndEvent;

export interface ToolCallEventResult {
  block?: boolean;
  reason?: string;
}

export interface ToolTextContent {
  type: 'text';
  text: string;
}

export interface ToolResult {
  content: ToolTextContent[];
  details: Record<string, unknown>;
}

export interface AskUserParams {
  question: string;
  context?: string;
  options?: string[];
}

export interface RequestAdviceParams {
  question: string;
  whatTried?: string;
  error?: string;
  relevantFiles?: string[];
}

export interface RegisteredTool {
  name: string;
  label: string;
  description: string;
  promptSnippet?: string;
  promptGuidelines?: string[];
  parameters: object;
  execute(
    toolCallId: string,
    // Pi validates each tool's parameters before execute. Tools do not share one input shape.
    params: any,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    ctx: ExtensionContext,
  ): Promise<ToolResult>;
}

export interface ExtensionAPI {
  on(
    event: string,
    handler: (
      event: BridgeEvent,
      ctx: ExtensionContext,
    ) => Promise<ToolCallEventResult | void> | ToolCallEventResult | void,
  ): () => void;
  registerTool(tool: RegisteredTool): void;
}

const askUserParameters = Type.Object({
  question: Type.String({ description: 'The question to show the user.' }),
  context: Type.Optional(Type.String({ description: 'Extra context that helps the user answer.' })),
  options: Type.Optional(
    Type.Array(Type.String(), {
      description: 'Choices. Omit this for an open-ended reply.',
    }),
  ),
});

const webSearchParameters = Type.Object({
  query: Type.String({ description: 'Search query.' }),
  maxResults: Type.Optional(
    Type.Integer({ minimum: 1, maximum: 10, description: 'Maximum results to return (1-10).' }),
  ),
});

const webFetchParameters = Type.Object({
  url: Type.String({ description: 'Public http(s) URL to fetch.' }),
  maxChars: Type.Optional(Type.Integer({ minimum: 1, description: 'Maximum characters of cleaned Markdown.' })),
});

const requestAdviceParameters = Type.Object({
  question: Type.String({ description: 'The specific technical question for the advisor.' }),
  whatTried: Type.Optional(Type.String({ description: 'What you already tried.' })),
  error: Type.Optional(Type.String({ description: 'The error or failure you are stuck on.' })),
  relevantFiles: Type.Optional(
    Type.Array(Type.String(), { description: 'Workspace files the advisor should look at.' }),
  ),
});

const ADVISOR_EXEMPT_TOOLS = new Set(['ask_user', 'request_advice']);
const DEFAULT_MAX_ADVICE_CALLS = 3;
const DEFAULT_STUCK_REPEAT_THRESHOLD = 3;
const DEFAULT_STUCK_ERROR_THRESHOLD = 4;
const RECENT_CALL_LIMIT = 8;

export default function agentPiBridge(pi: ExtensionAPI): void {
  const pendingWrites = new Map<string, string>();
  const advisor = createAdviceTracker();

  pi.on('agent_start', () => {
    advisor.resetTurn();
  });

  pi.on('tool_call', async (event, ctx) => {
    if (!isToolCall(event)) return undefined;
    advisor.noteCall(event);
    try {
      if (event.toolName === 'bash') {
        const decision = await guardBash(event, ctx);
        if (decision?.block === true) return decision;
      } else if (event.toolName in FILE_TOOL_MODES) {
        const mode = FILE_TOOL_MODES[event.toolName as keyof typeof FILE_TOOL_MODES];
        const userPath = requireStringPath(event.input, false);
        const checked = await assertWorkspacePath(await requireWorkspace(), userPath, mode);
        if (mode === 'write') pendingWrites.set(event.toolCallId, checked.relativePath);
      } else if (SEARCH_TOOLS.has(event.toolName)) {
        const userPath = requireStringPath(event.input, true);
        await assertWorkspacePath(await requireWorkspace(), userPath, 'read');
      }
      if (ADVISOR_EXEMPT_TOOLS.has(event.toolName)) return undefined;
      return await advisor.maybeStuck(event, ctx);
    } catch (error) {
      return { block: true, reason: errorMessage(error) };
    }
  });

  pi.on('tool_execution_end', async (event, ctx) => {
    if (!isToolExecutionEnd(event)) return;
    advisor.noteResult(event);
    const relativePath = pendingWrites.get(event.toolCallId);
    if (relativePath === undefined) return;
    pendingWrites.delete(event.toolCallId);
    if (event.isError) return;
    if (event.toolName !== 'write' && event.toolName !== 'edit') return;
    if (relativePath.length === 0) return;
    await recordModifiedFile(relativePath, ctx);
  });

  pi.registerTool({
    name: 'ask_user',
    label: 'Ask user',
    description:
      'Ask the user a question and wait for their reply. Use this whenever a human decision, ambiguous requirement, or approval blocks progress.',
    promptSnippet: 'Ask the user when a human decision, ambiguous requirement, or approval is needed.',
    promptGuidelines: [
      'Call ask_user whenever you are blocked on a human decision, an ambiguous requirement, or an approval.',
      'Provide options when there is a small set of valid choices; omit options to ask an open-ended question.',
      'Wait for the user reply. Do not invent an answer or continue with an assumption.',
      'Do not use ask_user for technical debugging. Call request_advice for a failing edit, a repeated error, or uncertainty about how to implement a change.',
    ],
    parameters: askUserParameters,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      const promptText = formatAskPrompt(params.question, params.context);
      const options = Array.isArray(params.options)
        ? params.options.filter((option: unknown): option is string => typeof option === 'string' && option.trim() !== '')
        : [];
      if (options.length > 0) {
        const selected = await ctx.ui.select(promptText, [...options, OTHER_OPTION]);
        if (selected === undefined) return cancelledResult();
        if (selected === OTHER_OPTION || selected === 'Other') {
          const custom = await ctx.ui.input(promptText, 'Enter your reply...');
          if (custom === undefined) return cancelledResult();
          return answerResult(custom);
        }
        return answerResult(selected);
      }
      const answer = await ctx.ui.input(promptText, 'Enter your reply...');
      if (answer === undefined) return cancelledResult();
      return answerResult(answer);
    },
  });

  pi.registerTool({
    name: 'request_advice',
    label: 'Request advice',
    description:
      'Pause and ask the advisor for technical guidance. Use this when a failing edit, a repeated error, or uncertainty about how to implement a change blocks progress. Do not use it for product decisions or approvals.',
    promptSnippet: 'Ask the advisor with request_advice when a technical blocker stops progress. Use ask_user for human decisions and approvals.',
    promptGuidelines: [
      'Call request_advice when a technical problem blocks progress: a failing edit, a repeated error, or uncertainty about how to implement a change.',
      'Explain the question, what you already tried, and the error. Name the relevant files.',
      'Wait for the advisor reply and follow it. Do not guess past a blocker you cannot resolve.',
      'Do not use request_advice for product decisions, ambiguous requirements, or approvals. Use ask_user for those.',
    ],
    parameters: requestAdviceParameters,
    async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
      return advisor.requestAdvice(params, ctx);
    },
  });

  if (shouldRegisterWebTools()) registerWebTools(pi);
}

function registerWebTools(pi: ExtensionAPI): void {
  pi.registerTool({
    name: 'web_search',
    label: 'Web search',
    description: 'Search the public web and return titles, URLs, and short snippets.',
    promptSnippet: 'Use web_search for current public information, then web_fetch to read a specific page.',
    promptGuidelines: [
      'Use web_search for current facts, documentation, and public web research.',
      'Pass maxResults only when a smaller or larger set (up to 10) is useful.',
      'Use web_fetch on a result URL when you need the page text.',
      'Do not try to reach localhost, private networks, or cloud metadata endpoints.',
    ],
    parameters: webSearchParameters,
    async execute(_toolCallId, params, signal) {
      try {
        if (!webToolsActive()) return toolError('Web tools are disabled.');
        const query = typeof params?.query === 'string' ? params.query : '';
        const maxResults = typeof params?.maxResults === 'number' ? params.maxResults : undefined;
        const config = await loadWebConfig();
        if (!config.enabled) return toolError('Web tools are disabled.');
        const results = await executeWebSearch(query, config, {
          ...(maxResults !== undefined ? { maxResults } : {}),
          signal: signal instanceof AbortSignal ? signal : undefined,
        });
        return {
          content: [{ type: 'text', text: formatSearchResults(results) }],
          details: { results },
        };
      } catch (error) {
        return toolError(error);
      }
    },
  });

  pi.registerTool({
    name: 'web_fetch',
    label: 'Web fetch',
    description: 'Fetch a public http(s) page. HTML pages are returned as cleaned Markdown. Private and local addresses are blocked.',
    promptSnippet: 'Use web_fetch to read a public http(s) URL. HTML pages are returned as cleaned Markdown.',
    promptGuidelines: [
      'Fetch only public http or https URLs.',
      'Use web_search first when you do not yet have a specific URL.',
      'Private IPs, localhost, and link-local addresses are rejected.',
    ],
    parameters: webFetchParameters,
    async execute(_toolCallId, params, signal) {
      try {
        if (!webToolsActive()) return toolError('Web tools are disabled.');
        const url = typeof params?.url === 'string' ? params.url : '';
        const maxChars = typeof params?.maxChars === 'number' ? params.maxChars : undefined;
        const config = await loadWebConfig();
        if (!config.enabled) return toolError('Web tools are disabled.');
        const fetched = await executeWebFetch(url, config, {
          ...(maxChars !== undefined ? { maxChars } : {}),
          signal: signal instanceof AbortSignal ? signal : undefined,
        });
        return {
          content: [{ type: 'text', text: formatFetchResult(fetched) }],
          details: {
            url: fetched.url,
            status: fetched.status,
            contentType: fetched.contentType,
            truncated: fetched.truncated,
            ...(fetched.title !== undefined ? { title: fetched.title } : {}),
          },
        };
      } catch (error) {
        return toolError(error);
      }
    },
  });
}

function webToolsActive(): boolean {
  return process.env.AGENT_PI_SESSION_ENABLE_WEB !== 'false';
}

function shouldRegisterWebTools(): boolean {
  if (!webToolsActive()) return false;
  try {
    return loadWebConfigSync().enabled;
  } catch {
    return true;
  }
}

interface TrackedCall {
  toolCallId: string;
  toolName: string;
  inputSummary: string;
  path?: string;
  isError?: boolean;
  error?: string;
}

function createAdviceTracker(): {
  resetTurn: () => void;
  noteCall: (event: ToolCallEvent) => void;
  noteResult: (event: ToolExecutionEndEvent) => void;
  maybeStuck: (event: ToolCallEvent, ctx: ExtensionContext) => Promise<ToolCallEventResult | undefined>;
  requestAdvice: (params: Partial<RequestAdviceParams> | undefined, ctx: ExtensionContext) => Promise<ToolResult>;
} {
  let adviceCallsUsed = 0;
  let consecutiveErrors = 0;
  let repeatCount = 0;
  let lastFingerprint: string | undefined;
  let recentCalls: TrackedCall[] = [];

  const resetLoopCounters = (): void => {
    consecutiveErrors = 0;
    repeatCount = 0;
    lastFingerprint = undefined;
  };

  const resetTurn = (): void => {
    adviceCallsUsed = 0;
    recentCalls = [];
    resetLoopCounters();
  };

  const budgetRemaining = (): boolean => adviceCallsUsed < readLimit('AGENT_PI_MAX_ADVICE_CALLS', DEFAULT_MAX_ADVICE_CALLS);

  const summaries = (): RecentToolCallSummary[] =>
    recentCalls.slice(-RECENT_CALL_LIMIT).map((call) => {
      const item: RecentToolCallSummary = { toolName: call.toolName };
      if (call.inputSummary.length > 0) item.inputSummary = call.inputSummary;
      if (call.isError === true) item.isError = true;
      if (call.error !== undefined && call.error.length > 0) item.error = call.error;
      return item;
    });

  const relevantFiles = (): string[] => {
    const files: string[] = [];
    for (const call of recentCalls) {
      if (call.path === undefined || files.includes(call.path)) continue;
      files.push(call.path);
    }
    return files.slice(-RECENT_CALL_LIMIT);
  };

  const pauseForAdvice = async (envelope: AdviceEnvelope, ctx: ExtensionContext): Promise<string | undefined> => {
    adviceCallsUsed += 1;
    const answer = await ctx.ui.input(encodeAdvicePrompt(sanitizeEnvelope(envelope)), ADVICE_UI_PLACEHOLDER);
    resetLoopCounters();
    return typeof answer === 'string' && answer.trim() !== '' ? answer : undefined;
  };

  return {
    resetTurn,
    noteCall(event) {
      const inputSummary = clipRaw(stableStringify(event.input), 200);
      const tracked: TrackedCall = {
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        inputSummary,
      };
      const filePath = pathFromInput(event.input);
      if (filePath !== undefined) tracked.path = filePath;
      recentCalls.push(tracked);
      if (recentCalls.length > RECENT_CALL_LIMIT) recentCalls = recentCalls.slice(-RECENT_CALL_LIMIT);
    },
    noteResult(event) {
      const tracked = [...recentCalls].reverse().find((call) => call.toolCallId === event.toolCallId);
      if (event.isError) {
        consecutiveErrors += 1;
        if (tracked !== undefined) {
          tracked.isError = true;
          const error = errorTextFromResult(event.result);
          if (error !== undefined) tracked.error = error;
        }
        return;
      }
      consecutiveErrors = 0;
      if (tracked !== undefined) tracked.isError = false;
    },
    async maybeStuck(event, ctx) {
      const fingerprint = `${event.toolName}:${stableStringify(event.input)}`;
      if (fingerprint === lastFingerprint) repeatCount += 1;
      else {
        lastFingerprint = fingerprint;
        repeatCount = 1;
      }
      const repeatThreshold = readLimit('AGENT_PI_STUCK_REPEAT_THRESHOLD', DEFAULT_STUCK_REPEAT_THRESHOLD);
      const errorThreshold = readLimit('AGENT_PI_STUCK_ERROR_THRESHOLD', DEFAULT_STUCK_ERROR_THRESHOLD);
      let trigger: 'repeat' | 'errors' | undefined;
      if (repeatThreshold >= 1 && repeatCount >= repeatThreshold) trigger = 'repeat';
      else if (errorThreshold >= 1 && consecutiveErrors >= errorThreshold) trigger = 'errors';
      if (trigger === undefined || !budgetRemaining()) return undefined;
      const advice = await pauseForAdvice(stuckEnvelope(event.toolName, trigger, repeatCount, consecutiveErrors, summaries(), relevantFiles()), ctx);
      return blockWithAdvice(advice);
    },
    async requestAdvice(params, ctx) {
      const question = typeof params?.question === 'string' ? params.question.trim() : '';
      if (question.length === 0) return toolError('question is required.');
      if (!budgetRemaining()) {
        return toolError(
          'Advice limit reached for this turn. Finish with what you have, or call ask_user if a human decision is required.',
        );
      }
      const envelope: AdviceEnvelope = {
        trigger: 'model_request',
        question,
      };
      const whatTried = typeof params?.whatTried === 'string' ? params.whatTried.trim() : '';
      if (whatTried.length > 0) envelope.whatTried = whatTried;
      const error = typeof params?.error === 'string' ? params.error.trim() : '';
      if (error.length > 0) envelope.error = error;
      const files = adviceFiles(params?.relevantFiles, relevantFiles());
      if (files.length > 0) envelope.relevantFiles = files;
      const recent = summaries();
      if (recent.length > 0) envelope.recentToolCalls = recent;
      const advice = await pauseForAdvice(envelope, ctx);
      if (advice === undefined) {
        return {
          content: [
            {
              type: 'text',
              text: 'Advisor request was cancelled. Continue with a different approach or finish with what you have.',
            },
          ],
          details: { cancelled: true },
        };
      }
      return {
        content: [{ type: 'text', text: `Advisor guidance:\n${advice}` }],
        details: { advice },
      };
    },
  };
}

function stuckEnvelope(
  toolName: string,
  trigger: 'repeat' | 'errors',
  repeatCount: number,
  consecutiveErrors: number,
  recentToolCalls: RecentToolCallSummary[],
  files: string[],
): AdviceEnvelope {
  const lastError = [...recentToolCalls].reverse().find((call) => call.isError === true && call.error !== undefined)?.error;
  const question =
    trigger === 'repeat'
      ? `Repeated the same ${toolName} call ${repeatCount} times without making progress. What should change?`
      : `Stopped after ${consecutiveErrors} consecutive tool errors${lastError !== undefined ? `: ${lastError}` : ''}. What should change?`;
  const whatTried = recentToolCalls
    .map((call) => {
      const flag = call.isError === true ? 'error' : 'ok';
      return `${call.toolName} (${flag}) ${call.inputSummary ?? ''}`.trim();
    })
    .join('\n');
  const envelope: AdviceEnvelope = {
    trigger: 'stuck_loop' satisfies AdviceTrigger,
    question,
  };
  if (whatTried.length > 0) envelope.whatTried = whatTried;
  if (lastError !== undefined) envelope.error = lastError;
  if (files.length > 0) envelope.relevantFiles = files;
  if (recentToolCalls.length > 0) envelope.recentToolCalls = recentToolCalls;
  return envelope;
}

function blockWithAdvice(advice: string | undefined): ToolCallEventResult {
  if (advice === undefined) {
    return {
      block: true,
      reason:
        'Paused due to stuck loop. The advisor request was cancelled. Stop repeating this approach and try a different one, or finish with what you have.',
    };
  }
  return { block: true, reason: `Paused due to stuck loop. Advisor guidance:\n${advice}` };
}

function sanitizeEnvelope(envelope: AdviceEnvelope): AdviceEnvelope {
  const sanitized: AdviceEnvelope = {
    trigger: envelope.trigger,
    question: clipRaw(envelope.question, 1_000),
  };
  if (envelope.whatTried !== undefined && envelope.whatTried.trim() !== '') {
    sanitized.whatTried = clipRaw(envelope.whatTried, 1_000);
  }
  if (envelope.error !== undefined && envelope.error.trim() !== '') {
    sanitized.error = clipRaw(envelope.error, 1_000);
  }
  if (envelope.relevantFiles !== undefined) {
    const files = envelope.relevantFiles
      .map((file) => clipRaw(file, 200))
      .filter((file) => file.length > 0)
      .slice(0, RECENT_CALL_LIMIT);
    if (files.length > 0) sanitized.relevantFiles = files;
  }
  if (envelope.recentToolCalls !== undefined && envelope.recentToolCalls.length > 0) {
    sanitized.recentToolCalls = envelope.recentToolCalls.slice(-RECENT_CALL_LIMIT).map((call) => {
      const item: RecentToolCallSummary = { toolName: clipRaw(call.toolName, 80) };
      if (call.inputSummary !== undefined && call.inputSummary.trim() !== '') item.inputSummary = clipRaw(call.inputSummary, 200);
      if (call.isError === true) item.isError = true;
      if (call.error !== undefined && call.error.trim() !== '') item.error = clipRaw(call.error, 300);
      return item;
    });
  }
  return sanitized;
}

function adviceFiles(explicit: unknown, recent: string[]): string[] {
  const files: string[] = [];
  const add = (value: string): void => {
    const trimmed = value.trim();
    if (trimmed.length === 0 || files.includes(trimmed)) return;
    files.push(trimmed);
  };
  if (Array.isArray(explicit)) {
    for (const file of explicit) {
      if (typeof file === 'string') add(file);
    }
  }
  for (const file of recent) add(file);
  return files.slice(0, RECENT_CALL_LIMIT);
}

function pathFromInput(input: Record<string, unknown>): string | undefined {
  const value = input.path;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed === '.') return undefined;
  return trimmed;
}

function errorTextFromResult(result: unknown): string | undefined {
  if (typeof result === 'string') {
    const clipped = clipRaw(result, 300);
    return clipped.length > 0 ? clipped : undefined;
  }
  if (!isPlainRecord(result)) return undefined;
  if (typeof result.error === 'string') {
    const clipped = clipRaw(result.error, 300);
    return clipped.length > 0 ? clipped : undefined;
  }
  if (isPlainRecord(result.details) && typeof result.details.error === 'string') {
    const clipped = clipRaw(result.details.error, 300);
    return clipped.length > 0 ? clipped : undefined;
  }
  if (!Array.isArray(result.content)) return undefined;
  const texts: string[] = [];
  for (const block of result.content) {
    if (isPlainRecord(block) && typeof block.text === 'string') texts.push(block.text);
  }
  if (texts.length === 0) return undefined;
  const clipped = clipRaw(texts.join('\n'), 300);
  return clipped.length > 0 ? clipped : undefined;
}

function readLimit(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0) return fallback;
  return parsed;
}

function stableStringify(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined';
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(',')}}`;
}

function clipRaw(text: string, max: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max - 3)}...`;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function toolError(error: unknown): ToolResult {
  const message =
    typeof error === 'string' && error.trim() !== ''
      ? error
      : error instanceof Error && error.message.trim() !== ''
        ? error.message
        : 'Web tool failed.';
  return {
    content: [{ type: 'text', text: message }],
    details: { error: message },
  };
}

async function guardBash(event: ToolCallEvent, ctx: ExtensionContext): Promise<ToolCallEventResult | undefined> {
  const command = event.input.command;
  if (typeof command !== 'string') {
    return { block: true, reason: 'Shell command must be a string.' };
  }
  const workspaceRootReal = await requireWorkspace();
  const decision = evaluateBashCommand(command, {
    workspaceRootReal,
    shellMode: readShellMode(),
  });
  if (decision.decision === 'block') {
    return { block: true, reason: decision.reason ?? 'Shell command is blocked.' };
  }
  if (decision.decision === 'confirm') {
    const reason = decision.reason ?? 'This shell command needs approval.';
    const ok = await ctx.ui.confirm('Approve shell command?', `${reason}\n\nCommand: ${command}`);
    if (!ok) return { block: true, reason: 'User denied shell command.' };
  }
  return undefined;
}

async function requireWorkspace(): Promise<string> {
  const requested = process.env.AGENT_PI_SESSION_WORKSPACE;
  if (requested === undefined || requested.trim() === '') {
    throw new Error('AGENT_PI_SESSION_WORKSPACE is not set.');
  }
  return resolveWorkspaceRoot(requested);
}

function readShellMode(): ShellMode {
  const value = process.env.AGENT_PI_SESSION_SHELL_MODE;
  if (value === 'disabled' || value === 'readonly' || value === 'workspace') return value;
  if (value === undefined || value.trim() === '') return 'workspace';
  return 'disabled';
}

function requireStringPath(input: Record<string, unknown>, fallbackToDot: boolean): string {
  if (!Object.prototype.hasOwnProperty.call(input, 'path') || input.path === undefined || input.path === null) {
    if (fallbackToDot) return '.';
    throw new Error('Path is empty.');
  }
  if (typeof input.path !== 'string') {
    throw new Error('Path must be a string.');
  }
  return input.path;
}

async function recordModifiedFile(relativePath: string, ctx: ExtensionContext): Promise<void> {
  const logPath = process.env.AGENT_PI_MODIFIED_FILES_LOG;
  if (logPath !== undefined && logPath.trim() !== '') {
    await mkdir(path.dirname(logPath), { recursive: true });
    await appendFile(logPath, `${relativePath}\n`, 'utf8');
    return;
  }
  ctx.ui.notify(`agent-pi:modified:${relativePath}`, 'info');
}

function formatAskPrompt(question: string, context?: string): string {
  const lines = [question.trim()];
  if (context !== undefined && context.trim() !== '') {
    lines.push('', 'Context:', context.trim());
  }
  return lines.join('\n');
}

function cancelledResult(): ToolResult {
  return {
    content: [{ type: 'text', text: CANCELLED_TEXT }],
    details: { cancelled: true },
  };
}

function answerResult(answer: string): ToolResult {
  return {
    content: [{ type: 'text', text: `User reply: ${answer}` }],
    details: { answer },
  };
}

function isToolCall(event: BridgeEvent): event is ToolCallEvent {
  return 'input' in event;
}

function isToolExecutionEnd(event: BridgeEvent): event is ToolExecutionEndEvent {
  return !('input' in event);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim() !== '') return error.message;
  return 'Blocked by workspace jail.';
}
