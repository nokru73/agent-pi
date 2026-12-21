/**
 * Typed subset of Pi v1.9.1 `--mode rpc` (newline-delimited JSON).
 * Event payloads are read defensively: Pi's internal message shapes vary,
 * and only the fields agent-pi needs (final text, tool ids, usage) are extracted.
 */

export const BLOCKING_UI_METHODS = ['select', 'confirm', 'input', 'editor'] as const;
export const PASSIVE_UI_METHODS = ['notify', 'setStatus', 'setWidget', 'setTitle', 'set_editor_text'] as const;

export type BlockingUiMethod = (typeof BLOCKING_UI_METHODS)[number];
export type PassiveUiMethod = (typeof PASSIVE_UI_METHODS)[number];

export interface PromptImage {
  type: 'image';
  data: string;
  mimeType: string;
}

export interface PromptCommand {
  id: string;
  type: 'prompt';
  message: string;
  images?: PromptImage[];
  streamingBehavior?: 'steer' | 'followUp';
}

export interface GetStateCommand {
  id: string;
  type: 'get_state';
}

export interface SetModelCommand {
  id: string;
  type: 'set_model';
  provider: string;
  modelId: string;
}

export interface AbortCommand {
  id: string;
  type: 'abort';
}

export interface ExtensionUiResponse {
  type: 'extension_ui_response';
  id: string;
  value?: string;
  confirmed?: boolean;
  cancelled?: boolean;
}

export type RpcCommand = PromptCommand | GetStateCommand | SetModelCommand | AbortCommand | ExtensionUiResponse;

export interface RpcResponse {
  type: 'response';
  id?: string;
  command: string;
  success: boolean;
  data?: unknown;
  error?: string;
}

export interface BlockingExtensionUiRequest {
  type: 'extension_ui_request';
  id: string;
  method: BlockingUiMethod;
  title?: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  timeout?: number;
}

/** Placeholder on an `input` dialog that marks an advisor pause, not a human question. */
export const ADVICE_UI_PLACEHOLDER = '__agent_pi_advice__';

export const ADVICE_TRIGGERS = ['model_request', 'stuck_loop'] as const;
export type AdviceTrigger = (typeof ADVICE_TRIGGERS)[number];

export interface RecentToolCallSummary {
  toolName: string;
  inputSummary?: string;
  isError?: boolean;
  error?: string;
}

export interface AdviceEnvelope {
  trigger: AdviceTrigger;
  question: string;
  whatTried?: string;
  error?: string;
  relevantFiles?: string[];
  recentToolCalls?: RecentToolCallSummary[];
}

export interface AdviceUiRequest extends AdviceEnvelope {
  id: string;
}

export interface SessionUsage {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens?: number;
}

export interface SessionModelRef {
  provider: string;
  modelId: string;
}

export interface JsonlParser {
  push(chunk: string): void;
  flush(): void;
}

const MAX_BUFFER_CHARS = 8_000_000;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isBlockingUiMethod(value: unknown): value is BlockingUiMethod {
  return typeof value === 'string' && (BLOCKING_UI_METHODS as readonly string[]).includes(value);
}

export function isPassiveUiMethod(value: unknown): value is PassiveUiMethod {
  return typeof value === 'string' && (PASSIVE_UI_METHODS as readonly string[]).includes(value);
}

export function createJsonlParser(onValue: (value: unknown) => void, onInvalidLine?: (line: string) => void): JsonlParser {
  let buffer = '';

  const consume = (line: string): void => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed) as unknown;
    } catch {
      onInvalidLine?.(trimmed);
      return;
    }
    try {
      onValue(parsed);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      onInvalidLine?.(message);
    }
  };

  return {
    push(chunk: string) {
      buffer += chunk;
      if (buffer.length > MAX_BUFFER_CHARS) {
        buffer = '';
        onInvalidLine?.('Pi stdout exceeded 8MB without a newline.');
        return;
      }
      let newlineAt = buffer.indexOf('\n');
      while (newlineAt !== -1) {
        const line = buffer.slice(0, newlineAt).replace(/\r$/, '');
        buffer = buffer.slice(newlineAt + 1);
        consume(line);
        newlineAt = buffer.indexOf('\n');
      }
    },
    flush() {
      if (buffer.length > 0) consume(buffer.replace(/\r$/, ''));
      buffer = '';
    },
  };
}

export type UiClassification =
  | { kind: 'blocking'; request: BlockingExtensionUiRequest }
  | { kind: 'advice'; request: AdviceUiRequest }
  | { kind: 'passive'; method: string };

export function encodeAdvicePrompt(envelope: AdviceEnvelope): string {
  const payload: Record<string, unknown> = {
    trigger: envelope.trigger,
    question: envelope.question,
  };
  if (envelope.whatTried !== undefined) payload.whatTried = envelope.whatTried;
  if (envelope.error !== undefined) payload.error = envelope.error;
  if (envelope.relevantFiles !== undefined && envelope.relevantFiles.length > 0) {
    payload.relevantFiles = envelope.relevantFiles;
  }
  if (envelope.recentToolCalls !== undefined && envelope.recentToolCalls.length > 0) {
    payload.recentToolCalls = envelope.recentToolCalls;
  }
  return JSON.stringify(payload);
}

/**
 * Advisor pauses are `input` dialogs whose placeholder is `ADVICE_UI_PLACEHOLDER`.
 * The title is a JSON envelope. A missing or invalid title still counts as advice,
 * using the raw title as the question, so the pause is not shown to the user as a prompt.
 */
export function parseAdviceEnvelope(title: string | undefined): AdviceEnvelope {
  const fallbackQuestion = clipRaw(title ?? '', 1_000);
  const fallback: AdviceEnvelope = {
    trigger: 'model_request',
    question: fallbackQuestion.length > 0 ? fallbackQuestion : 'The local model requested advice.',
  };
  if (title === undefined || title.trim() === '') {
    return { trigger: 'model_request', question: 'The local model requested advice.' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(title) as unknown;
  } catch {
    return fallback;
  }
  if (!isRecord(parsed)) return fallback;
  const trigger: AdviceTrigger = parsed.trigger === 'stuck_loop' ? 'stuck_loop' : 'model_request';
  const question =
    typeof parsed.question === 'string' && parsed.question.trim() !== ''
      ? clipRaw(parsed.question, 2_000)
      : fallback.question;
  const envelope: AdviceEnvelope = { trigger, question };
  const whatTried = optionalText(parsed.whatTried, 2_000);
  if (whatTried !== undefined) envelope.whatTried = whatTried;
  const error = optionalText(parsed.error, 2_000);
  if (error !== undefined) envelope.error = error;
  if (Array.isArray(parsed.relevantFiles)) {
    const files = parsed.relevantFiles
      .filter((file): file is string => typeof file === 'string' && file.trim() !== '')
      .map((file) => clipRaw(file, 200))
      .slice(0, 20);
    if (files.length > 0) envelope.relevantFiles = files;
  }
  if (Array.isArray(parsed.recentToolCalls)) {
    const calls: RecentToolCallSummary[] = [];
    for (const call of parsed.recentToolCalls) {
      if (!isRecord(call) || typeof call.toolName !== 'string' || call.toolName.trim() === '') continue;
      const item: RecentToolCallSummary = { toolName: clipRaw(call.toolName, 80) };
      const inputSummary = optionalText(call.inputSummary, 200);
      if (inputSummary !== undefined) item.inputSummary = inputSummary;
      if (call.isError === true) item.isError = true;
      const callError = optionalText(call.error, 300);
      if (callError !== undefined) item.error = callError;
      calls.push(item);
      if (calls.length === 8) break;
    }
    if (calls.length > 0) envelope.recentToolCalls = calls;
  }
  return envelope;
}

/** Dialog methods block the Pi subprocess. Everything else is logged and ignored. */
export function classifyUiRequest(value: unknown): UiClassification | undefined {
  if (!isRecord(value) || value.type !== 'extension_ui_request') return undefined;
  if (isBlockingUiMethod(value.method)) {
    if (typeof value.id !== 'string' || value.id.length === 0) {
      return { kind: 'passive', method: value.method };
    }
    if (value.method === 'input' && value.placeholder === ADVICE_UI_PLACEHOLDER) {
      const title = typeof value.title === 'string' ? value.title : undefined;
      return { kind: 'advice', request: { id: value.id, ...parseAdviceEnvelope(title) } };
    }
    const request: BlockingExtensionUiRequest = {
      type: 'extension_ui_request',
      id: value.id,
      method: value.method,
    };
    if (typeof value.title === 'string') request.title = value.title;
    if (typeof value.message === 'string') request.message = value.message;
    if (typeof value.placeholder === 'string') request.placeholder = value.placeholder;
    if (typeof value.timeout === 'number' && Number.isFinite(value.timeout)) request.timeout = value.timeout;
    if (Array.isArray(value.options)) {
      const options = value.options.filter((option): option is string => typeof option === 'string');
      if (options.length > 0) request.options = options;
    }
    return { kind: 'blocking', request };
  }
  const method = typeof value.method === 'string' && value.method.length > 0 ? value.method : 'unknown';
  return { kind: 'passive', method };
}

export function asRpcResponse(value: unknown): RpcResponse | undefined {
  if (!isRecord(value) || value.type !== 'response') return undefined;
  const response: RpcResponse = {
    type: 'response',
    command: typeof value.command === 'string' ? value.command : '',
    success: value.success === true,
  };
  if (typeof value.id === 'string') response.id = value.id;
  if (typeof value.error === 'string') response.error = value.error;
  if ('data' in value) response.data = value.data;
  return response;
}

export function agentEndWillRetry(value: unknown): boolean {
  return isRecord(value) && value.type === 'agent_end' && value.willRetry === true;
}

export function modelRefFromUnknown(value: unknown): SessionModelRef | undefined {
  if (!isRecord(value)) return undefined;
  const source = isRecord(value.model) ? value.model : value;
  const provider = typeof source.provider === 'string' && source.provider.length > 0 ? source.provider : undefined;
  const modelId =
    typeof source.modelId === 'string' && source.modelId.length > 0
      ? source.modelId
      : typeof source.id === 'string' && source.id.length > 0
        ? source.id
        : undefined;
  if (provider === undefined || modelId === undefined) return undefined;
  return { provider, modelId };
}

export function usageFromEvent(value: unknown): SessionUsage | undefined {
  if (!isRecord(value)) return undefined;
  const direct = coerceUsage(value.usage);
  if (direct !== undefined) return direct;
  if (isRecord(value.message)) {
    const fromMessage = coerceUsage(value.message.usage);
    if (fromMessage !== undefined) return fromMessage;
  }
  if (Array.isArray(value.messages)) {
    for (let index = value.messages.length - 1; index >= 0; index -= 1) {
      const message = value.messages[index];
      if (!isRecord(message)) continue;
      const parsed = coerceUsage(message.usage);
      if (parsed !== undefined) return parsed;
    }
  }
  return undefined;
}

export function assistantTextFromEvent(value: unknown): string | undefined {
  if (!isRecord(value)) return undefined;
  const direct = textFromMessage(value.message);
  if (direct !== undefined) return direct;
  if (Array.isArray(value.messages)) {
    for (let index = value.messages.length - 1; index >= 0; index -= 1) {
      const text = textFromMessage(value.messages[index]);
      if (text !== undefined) return text;
    }
  }
  const nested = value.assistantMessageEvent;
  if (isRecord(nested)) {
    if ((nested.type === 'text_end' || nested.type === 'done') && typeof nested.content === 'string') {
      const content = nested.content.trim();
      if (content.length > 0) return content;
    }
    const fromNestedMessage = textFromMessage(nested.message);
    if (fromNestedMessage !== undefined) return fromNestedMessage;
    const fromError = textFromMessage(nested.error);
    if (fromError !== undefined) return fromError;
  }
  return undefined;
}

export function conciseText(text: string, max = 2_000): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, max - 3)}...`;
}

function clipRaw(text: string, max: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max - 3)}...`;
}

function optionalText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const clipped = clipRaw(value, max);
  return clipped.length > 0 ? clipped : undefined;
}

function textFromMessage(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (!isRecord(value)) return undefined;
  if (value.role !== undefined && value.role !== 'assistant') return undefined;
  const content = value.content;
  if (typeof content === 'string') {
    const trimmed = content.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === 'thinking') continue;
    if (typeof block.text === 'string' && (block.type === undefined || block.type === 'text')) {
      parts.push(block.text);
    }
  }
  const joined = parts.join('\n').trim();
  return joined.length > 0 ? joined : undefined;
}

function coerceUsage(value: unknown): SessionUsage | undefined {
  if (!isRecord(value)) return undefined;
  const inputTokens = firstNumber(value, ['inputTokens', 'input', 'prompt_tokens', 'promptTokens']);
  const outputTokens = firstNumber(value, ['outputTokens', 'output', 'completion_tokens', 'completionTokens']);
  const cacheReadTokens = firstNumber(value, ['cacheReadTokens', 'cacheRead', 'cache_read']);
  const cacheWriteTokens = firstNumber(value, ['cacheWriteTokens', 'cacheWrite', 'cache_write']);
  let totalTokens = firstNumber(value, ['totalTokens', 'total', 'total_tokens']);
  if (totalTokens === undefined && (inputTokens !== undefined || outputTokens !== undefined)) {
    totalTokens = (inputTokens ?? 0) + (outputTokens ?? 0) + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0);
  }
  const usage: SessionUsage = {};
  if (inputTokens !== undefined) usage.inputTokens = inputTokens;
  if (outputTokens !== undefined) usage.outputTokens = outputTokens;
  if (cacheReadTokens !== undefined) usage.cacheReadTokens = cacheReadTokens;
  if (cacheWriteTokens !== undefined) usage.cacheWriteTokens = cacheWriteTokens;
  if (totalTokens !== undefined) usage.totalTokens = totalTokens;
  return Object.keys(usage).length > 0 ? usage : undefined;
}

function firstNumber(record: Record<string, unknown>, keys: string[]): number | undefined {
  for (const key of keys) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  }
  return undefined;
}
