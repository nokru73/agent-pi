import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { open, readFile, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { Logger } from '../mcp/logger.js';
import { createLogger } from '../mcp/logger.js';
import { AppError } from '../mcp/responses.js';
import { resolveWebConfigPath } from '../web/config.js';
import type { ShellMode } from '../security/bash-policy.js';
import { WorkspaceJailError, resolveWorkspaceRoot } from '../security/workspace-jail.js';
import {
  PiRpcProcess,
  probeBwrapOnce,
  readSandboxMode,
  type SandboxMode,
  type TurnOutcome,
  type TurnProgressCallback,
} from './process.js';
import type {
  AdviceTrigger,
  AdviceUiRequest,
  BlockingExtensionUiRequest,
  ExtensionUiResponse,
  PromptImage,
  RecentToolCallSummary,
  SessionModelRef,
  SessionUsage,
} from './protocol.js';

export const SESSION_STATUSES = ['running', 'awaiting_user_input', 'needs_advice', 'completed', 'failed', 'cancelled'] as const;
export const MAX_ADVICE_DIFF_CHARS = 8_192;
export type SessionStatus = (typeof SESSION_STATUSES)[number];

export interface SessionUserPrompt {
  requestId: string;
  method: BlockingExtensionUiRequest['method'];
  title?: string;
  message?: string;
  options?: string[];
}

export interface SessionAdviceRequest {
  requestId: string;
  trigger: AdviceTrigger;
  question: string;
  whatTried?: string;
  error?: string;
  relevantFiles?: string[];
  recentToolCalls?: RecentToolCallSummary[];
  diff?: string;
  diffTruncated?: boolean;
}

export interface SessionTurnOutput {
  sessionId: string;
  status: SessionStatus;
  workspaceRoot: string;
  model?: SessionModelRef;
  modifiedFiles: string[];
  toolCallCount: number;
  summary?: string;
  userPrompt?: SessionUserPrompt;
  adviceRequest?: SessionAdviceRequest;
  error?: string;
  sandboxedWith: 'bwrap' | 'none';
  nextAction: string;
  usage?: SessionUsage;
}

export interface StartSessionParams {
  task: string;
  workspaceRoot: string;
  provider?: string;
  modelId?: string;
  workspaceContext?: string;
  shellMode?: ShellMode;
  enableWeb?: boolean;
  images?: Array<{ data: string; mimeType: string }>;
  turnTimeoutMs?: number;
  /** Advice pauses allowed for this session. Defaults to AGENT_PI_MAX_ADVICE_CALLS or 3. */
  maxAdviceCalls?: number;
  onProgress?: TurnProgressCallback;
}

export interface SubmitReplyParams {
  requestId: string;
  value?: string;
  confirmed?: boolean;
  cancelled?: boolean;
  onProgress?: TurnProgressCallback;
}

export interface SubmitAdviceParams {
  requestId: string;
  advice?: string;
  cancelled?: boolean;
  onProgress?: TurnProgressCallback;
}

export interface SendMessageParams {
  message: string;
  images?: Array<{ data: string; mimeType: string }>;
  turnTimeoutMs?: number;
  onProgress?: TurnProgressCallback;
}

export interface PiSessionManagerOptions {
  logger?: Logger;
  webConfigPath?: string;
  piBin?: string;
  agentDir?: string;
  extensionPath?: string;
  sandboxMode?: SandboxMode;
  bwrapBin?: string;
  bwrapAvailable?: boolean;
  shellMode?: ShellMode;
  maxConcurrentSessions?: number;
  idleTimeoutMs?: number;
  defaultTurnTimeoutMs?: number;
  maxAdviceCalls?: number;
}

interface ManagedSession {
  id: string;
  status: SessionStatus;
  workspaceRoot: string;
  shellMode: ShellMode;
  enableWeb: boolean;
  process: PiRpcProcess;
  model?: SessionModelRef;
  pendingUiRequest?: BlockingExtensionUiRequest;
  pendingAdviceRequest?: AdviceUiRequest;
  modifiedFiles: string[];
  error?: string;
  busy: boolean;
  turnTimeoutMs: number;
  createdAt: number;
  lastActivityAt: number;
}

const DEFAULT_MAX_SESSIONS = 4;
const DEFAULT_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_TURN_TIMEOUT_MS = 10 * 60 * 1000;

export function warmSandboxProbe(): void {
  if (readSandboxMode() === 'none') return;
  void probeBwrapOnce();
}

export class PiSessionManager {
  private readonly logger: Logger;
  private readonly webConfigPath: string;
  private readonly piBin?: string;
  private readonly agentDir?: string;
  private readonly extensionPath?: string;
  private readonly sandboxMode?: SandboxMode;
  private readonly bwrapBin?: string;
  private readonly bwrapAvailable?: boolean;
  private readonly defaultShellMode: ShellMode;
  private readonly maxConcurrentSessions: number;
  private readonly idleTimeoutMs: number;
  private readonly defaultTurnTimeoutMs: number;
  private readonly defaultMaxAdviceCalls: number;
  private readonly sessions = new Map<string, ManagedSession>();
  private gate: Promise<void> = Promise.resolve();
  private idleTimer?: NodeJS.Timeout;
  private closePromise?: Promise<void>;

  constructor(options: PiSessionManagerOptions = {}) {
    this.logger = options.logger ?? createLogger();
    this.webConfigPath = options.webConfigPath ?? resolveWebConfigPath();
    this.piBin = options.piBin;
    this.agentDir = options.agentDir;
    this.extensionPath = options.extensionPath;
    this.sandboxMode = options.sandboxMode;
    this.bwrapBin = options.bwrapBin;
    this.bwrapAvailable = options.bwrapAvailable;
    this.defaultShellMode = options.shellMode ?? shellModeFromEnv();
    this.maxConcurrentSessions = options.maxConcurrentSessions ?? DEFAULT_MAX_SESSIONS;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.defaultTurnTimeoutMs = options.defaultTurnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
    this.defaultMaxAdviceCalls = options.maxAdviceCalls ?? maxAdviceFromEnv();
    const intervalMs = Math.min(Math.max(this.idleTimeoutMs, 50), 30_000);
    this.idleTimer = setInterval(() => {
      if (this.closePromise !== undefined) return;
      void this.withGate(() => this.reapUnlocked()).catch((error: unknown) => {
        this.logger.warn('idle reap failed', { message: errorText(error) });
      });
    }, intervalMs);
    this.idleTimer.unref();
  }

  async startSession(params: StartSessionParams): Promise<SessionTurnOutput> {
    const task = params.task.trim();
    if (task.length === 0) throw new AppError('VALIDATION_ERROR', 'Task is empty.');
    const shellMode = params.shellMode ?? this.defaultShellMode;
    const enableWeb = params.enableWeb !== false;
    const turnTimeoutMs = params.turnTimeoutMs ?? this.defaultTurnTimeoutMs;
    if (
      params.maxAdviceCalls !== undefined &&
      (!Number.isInteger(params.maxAdviceCalls) || params.maxAdviceCalls < 0)
    ) {
      throw new AppError('VALIDATION_ERROR', 'maxAdviceCalls must be a non-negative integer.');
    }
    const maxAdviceCalls = params.maxAdviceCalls ?? this.defaultMaxAdviceCalls;
    let workspaceRoot: string;
    try {
      workspaceRoot = await resolveWorkspaceRoot(params.workspaceRoot);
    } catch (error) {
      throw mapError(error);
    }

    const session = await this.withGate(async () => {
      await this.reapUnlocked();
      if (this.liveCount() >= this.maxConcurrentSessions) {
        throw new AppError(
          'CONFLICT',
          `Too many Pi sessions are running (max ${this.maxConcurrentSessions}). Cancel one or wait for idle cleanup.`,
        );
      }
      let proc: PiRpcProcess;
      try {
        proc = await PiRpcProcess.start({
          sessionId: `sess_${randomUUID()}`,
          workspaceRootReal: workspaceRoot,
          shellMode,
          enableWeb,
          webConfigPath: this.webConfigPath,
          sandboxMode: this.sandboxMode ?? readSandboxMode(),
          logger: this.logger,
          provider: params.provider,
          modelId: params.modelId,
          piBin: this.piBin,
          agentDir: this.agentDir,
          extensionPath: this.extensionPath,
          bwrapBin: this.bwrapBin,
          bwrapAvailable: this.bwrapAvailable,
          defaultTurnTimeoutMs: this.defaultTurnTimeoutMs,
          maxAdviceCalls,
        });
      } catch (error) {
        throw mapError(error);
      }
      const created: ManagedSession = {
        id: proc.sessionId,
        status: 'running',
        workspaceRoot,
        shellMode,
        enableWeb,
        process: proc,
        modifiedFiles: [],
        busy: true,
        turnTimeoutMs,
        createdAt: Date.now(),
        lastActivityAt: Date.now(),
      };
      this.sessions.set(created.id, created);
      return created;
    });

    try {
      if (params.provider !== undefined && params.modelId !== undefined) {
        session.model = await session.process.setModel(params.provider, params.modelId);
      } else {
        session.model = await session.process.refreshModelFromState();
      }
      const outcome = await session.process.prompt(
        buildTaskPrompt(task, session.workspaceRoot, params.workspaceContext),
        toPromptImages(params.images),
        session.turnTimeoutMs,
        params.onProgress,
      );
      this.applyOutcome(session, outcome);
      return await this.present(session);
    } catch (error) {
      this.sessions.delete(session.id);
      await session.process.abort().catch(() => undefined);
      throw mapError(error);
    } finally {
      session.busy = false;
    }
  }

  async submitUserReply(sessionId: string, params: SubmitReplyParams): Promise<SessionTurnOutput> {
    if (params.cancelled !== true && params.confirmed === undefined && (params.value === undefined || params.value.trim() === '')) {
      throw new AppError('VALIDATION_ERROR', 'A user reply needs value, confirmed, or cancelled.');
    }
    const session = await this.withGate(async () => {
      await this.reapUnlocked();
      return this.claimReply(sessionId, params.requestId);
    });
    return this.finishTurn(session, () => {
      const response: ExtensionUiResponse = { type: 'extension_ui_response', id: params.requestId };
      if (params.cancelled === true) {
        response.cancelled = true;
      } else {
        if (params.value !== undefined) response.value = params.value;
        if (params.confirmed !== undefined) response.confirmed = params.confirmed;
      }
      return session.process.respondToUi(response, session.turnTimeoutMs, params.onProgress);
    });
  }

  async submitAdvice(sessionId: string, params: SubmitAdviceParams): Promise<SessionTurnOutput> {
    if (params.cancelled !== true && (params.advice === undefined || params.advice.trim() === '')) {
      throw new AppError('VALIDATION_ERROR', 'Advice is required unless cancelled.');
    }
    const session = await this.withGate(async () => {
      await this.reapUnlocked();
      return this.claimAdvice(sessionId, params.requestId);
    });
    return this.finishTurn(session, () => {
      const response: ExtensionUiResponse = { type: 'extension_ui_response', id: params.requestId };
      if (params.cancelled === true) {
        response.cancelled = true;
      } else if (params.advice !== undefined) {
        response.value = params.advice;
      }
      return session.process.respondToUi(response, session.turnTimeoutMs, params.onProgress);
    });
  }

  async sendMessage(sessionId: string, params: SendMessageParams): Promise<SessionTurnOutput> {
    const message = params.message.trim();
    if (message.length === 0) throw new AppError('VALIDATION_ERROR', 'Message is empty.');
    const session = await this.withGate(async () => {
      await this.reapUnlocked();
      const found = this.require(sessionId);
      if (found.busy) throw new AppError('INVALID_STATE', 'Session is busy with another turn.');
      if (found.status !== 'completed') {
        throw new AppError('INVALID_STATE', 'Send a follow-up only after the session has completed a turn.', {
          status: found.status,
        });
      }
      if (!found.process.isAlive) throw new AppError('PI_UNAVAILABLE', 'Pi subprocess is not running.');
      found.busy = true;
      found.status = 'running';
      found.pendingUiRequest = undefined;
      found.pendingAdviceRequest = undefined;
      found.lastActivityAt = Date.now();
      if (params.turnTimeoutMs !== undefined) found.turnTimeoutMs = params.turnTimeoutMs;
      return found;
    });
    return this.finishTurn(session, () =>
      session.process.prompt(message, toPromptImages(params.images), session.turnTimeoutMs, params.onProgress),
    );
  }

  async getSession(sessionId: string): Promise<SessionTurnOutput> {
    const session = await this.withGate(async () => {
      await this.reapUnlocked();
      const found = this.require(sessionId);
      found.lastActivityAt = Date.now();
      return found;
    });
    return this.present(session);
  }

  async listSessions(filter?: { status?: SessionStatus }): Promise<SessionTurnOutput[]> {
    const sessions = await this.withGate(async () => {
      await this.reapUnlocked();
      return [...this.sessions.values()].filter(
        (session) => filter?.status === undefined || session.status === filter.status,
      );
    });
    const views: SessionTurnOutput[] = [];
    for (const session of sessions) views.push(await this.present(session));
    return views;
  }

  async cancelSession(sessionId: string): Promise<SessionTurnOutput> {
    const session = await this.withGate(async () => {
      const found = this.require(sessionId);
      found.busy = true;
      found.status = 'cancelled';
      found.pendingUiRequest = undefined;
      found.pendingAdviceRequest = undefined;
      found.error = undefined;
      found.lastActivityAt = Date.now();
      return found;
    });
    try {
      await this.refreshFiles(session);
      await session.process.abort();
      return await this.present(session);
    } finally {
      session.busy = false;
    }
  }

  async closeAll(): Promise<void> {
    if (this.closePromise !== undefined) return this.closePromise;
    this.closePromise = this.closeInner();
    return this.closePromise;
  }

  private async closeInner(): Promise<void> {
    if (this.idleTimer !== undefined) {
      clearInterval(this.idleTimer);
      this.idleTimer = undefined;
    }
    await this.withGate(async () => {
      const sessions = [...this.sessions.values()];
      this.sessions.clear();
      await Promise.all(sessions.map((session) => session.process.abort().catch(() => undefined)));
    });
  }

  private claimReply(sessionId: string, requestId: string): ManagedSession {
    const found = this.require(sessionId);
    if (found.busy) throw new AppError('INVALID_STATE', 'Session is busy with another turn.');
    if (found.status !== 'awaiting_user_input' || found.pendingUiRequest === undefined) {
      throw new AppError('INVALID_STATE', 'Session is not waiting for a user reply.', { status: found.status });
    }
    if (found.pendingUiRequest.id !== requestId) {
      throw new AppError('VALIDATION_ERROR', 'requestId does not match the pending question.', {
        requestId,
        expected: found.pendingUiRequest.id,
      });
    }
    if (!found.process.isAlive) throw new AppError('PI_UNAVAILABLE', 'Pi subprocess is not running.');
    found.busy = true;
    found.status = 'running';
    found.pendingUiRequest = undefined;
    found.lastActivityAt = Date.now();
    return found;
  }

  private claimAdvice(sessionId: string, requestId: string): ManagedSession {
    const found = this.require(sessionId);
    if (found.busy) throw new AppError('INVALID_STATE', 'Session is busy with another turn.');
    if (found.status !== 'needs_advice' || found.pendingAdviceRequest === undefined) {
      throw new AppError('INVALID_STATE', 'Session is not waiting for advice.', { status: found.status });
    }
    if (found.pendingAdviceRequest.id !== requestId) {
      throw new AppError('VALIDATION_ERROR', 'requestId does not match the pending advice request.', {
        requestId,
        expected: found.pendingAdviceRequest.id,
      });
    }
    if (!found.process.isAlive) throw new AppError('PI_UNAVAILABLE', 'Pi subprocess is not running.');
    found.busy = true;
    found.status = 'running';
    found.pendingAdviceRequest = undefined;
    found.lastActivityAt = Date.now();
    return found;
  }

  private async finishTurn(session: ManagedSession, run: () => Promise<TurnOutcome>): Promise<SessionTurnOutput> {
    try {
      const outcome = await run();
      this.applyOutcome(session, outcome);
      return await this.present(session);
    } catch (error) {
      session.status = 'failed';
      session.error = errorText(error);
      session.pendingUiRequest = undefined;
      session.pendingAdviceRequest = undefined;
      throw mapError(error);
    } finally {
      session.busy = false;
    }
  }

  private applyOutcome(session: ManagedSession, outcome: TurnOutcome): void {
    if (session.status === 'cancelled') return;
    session.lastActivityAt = Date.now();
    if (outcome.outcome === 'needs_advice') {
      session.status = 'needs_advice';
      session.pendingAdviceRequest = outcome.adviceRequest;
      session.pendingUiRequest = undefined;
      session.error = undefined;
      return;
    }
    session.pendingAdviceRequest = undefined;
    if (outcome.outcome === 'awaiting_user_input') {
      session.status = 'awaiting_user_input';
      session.pendingUiRequest = outcome.uiRequest;
      session.error = undefined;
      return;
    }
    session.pendingUiRequest = undefined;
    if (outcome.outcome === 'completed') {
      session.status = 'completed';
      session.error = undefined;
      return;
    }
    session.status = 'failed';
    session.error = outcome.error;
  }

  private async present(session: ManagedSession): Promise<SessionTurnOutput> {
    const modifiedFiles = await this.refreshFiles(session);
    const userPrompt = session.pendingUiRequest === undefined ? undefined : toUserPrompt(session.pendingUiRequest);
    const output: SessionTurnOutput = {
      sessionId: session.id,
      status: session.status,
      workspaceRoot: session.workspaceRoot,
      modifiedFiles,
      toolCallCount: session.process.toolCallCount,
      sandboxedWith: session.process.sandboxedWith,
      nextAction: nextActionFor(session.status, userPrompt?.method),
    };
    const model = session.model ?? session.process.model;
    if (model !== undefined) output.model = { ...model };
    if (session.process.summary !== undefined && session.process.summary.length > 0) output.summary = session.process.summary;
    if (userPrompt !== undefined) output.userPrompt = userPrompt;
    if (session.status === 'needs_advice' && session.pendingAdviceRequest !== undefined) {
      const captured = await captureWorkspaceDiff(session.workspaceRoot, modifiedFiles);
      output.adviceRequest = { ...toAdviceRequest(session.pendingAdviceRequest), ...captured };
    }
    if (session.status === 'failed' && session.error !== undefined && session.error.length > 0) output.error = session.error;
    if (session.process.usage !== undefined) output.usage = { ...session.process.usage };
    return output;
  }

  private async refreshFiles(session: ManagedSession): Promise<string[]> {
    if (session.process.logRemoved) return session.modifiedFiles;
    session.modifiedFiles = await readModifiedFiles(session.process.modifiedFilesLog);
    return session.modifiedFiles;
  }

  private async reapUnlocked(): Promise<void> {
    if (this.closePromise !== undefined) return;
    const now = Date.now();
    const stale = [...this.sessions.values()].filter(
      (session) => !session.busy && now - session.lastActivityAt >= this.idleTimeoutMs,
    );
    await Promise.all(
      stale.map(async (session) => {
        this.sessions.delete(session.id);
        await session.process.abort().catch(() => undefined);
      }),
    );
  }

  private require(sessionId: string): ManagedSession {
    const session = this.sessions.get(sessionId);
    if (session === undefined) throw new AppError('NOT_FOUND', `Session not found: ${sessionId}`);
    return session;
  }

  private liveCount(): number {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.status === 'cancelled') continue;
      if (session.process.isAlive) count += 1;
    }
    return count;
  }

  private async withGate<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.gate;
    let release = (): void => undefined;
    this.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

export function buildTaskPrompt(task: string, workspaceRoot: string, workspaceContext?: string): string {
  const lines = [`Workspace: ${workspaceRoot}`, '', 'Task:', task.trim()];
  if (workspaceContext !== undefined && workspaceContext.trim() !== '') {
    lines.push('', 'Workspace context:', workspaceContext.trim());
  }
  lines.push(
    '',
    'When a technical problem blocks progress, call request_advice with a specific question, what you already tried, and the error. Wait for the advisor reply and follow it.',
    'When you are blocked on a human decision, an ambiguous requirement, or an approval, call ask_user and wait for the reply. Do not invent an answer or continue with an assumption.',
  );
  return lines.join('\n');
}

function toAdviceRequest(request: AdviceUiRequest): SessionAdviceRequest {
  const advice: SessionAdviceRequest = {
    requestId: request.id,
    trigger: request.trigger,
    question: request.question,
  };
  if (request.whatTried !== undefined) advice.whatTried = request.whatTried;
  if (request.error !== undefined) advice.error = request.error;
  if (request.relevantFiles !== undefined) advice.relevantFiles = [...request.relevantFiles];
  if (request.recentToolCalls !== undefined) {
    advice.recentToolCalls = request.recentToolCalls.map((call) => ({ ...call }));
  }
  return advice;
}

const DIFF_TIMEOUT_MS = 3_000;
const DIFF_MAX_BUFFER = 256_000;
const UNTRACKED_PREVIEW_CHARS = 2_000;

export async function captureWorkspaceDiff(
  workspaceRoot: string,
  modifiedFiles: string[],
): Promise<{ diff?: string; diffTruncated?: boolean }> {
  try {
    const paths = modifiedFiles.map(safeRelative).filter((file): file is string => file !== undefined);
    if (paths.length === 0) return {};
    const inside = await runGit(workspaceRoot, ['rev-parse', '--is-inside-work-tree']);
    if (inside?.trim() !== 'true') return {};

    const chunks: string[] = [];
    const unstaged = await runGit(workspaceRoot, ['diff', '--no-ext-diff', '--', ...paths]);
    if (unstaged !== undefined && unstaged.trim().length > 0) chunks.push(unstaged.trim());
    const staged = await runGit(workspaceRoot, ['diff', '--cached', '--no-ext-diff', '--', ...paths]);
    if (staged !== undefined && staged.trim().length > 0) chunks.push(staged.trim());

    const status = await runGit(workspaceRoot, ['-c', 'status.showUntrackedFiles=all', 'status', '--porcelain', '--', ...paths]);
    if (status !== undefined) {
      for (const line of status.split(/\r?\n/)) {
        if (!line.startsWith('?? ')) continue;
        const relative = porcelainPath(line.slice(3));
        const safe = relative === undefined ? undefined : safeRelative(relative);
        if (safe === undefined) continue;
        const preview = await readCapped(path.join(workspaceRoot, safe), UNTRACKED_PREVIEW_CHARS, workspaceRoot);
        if (preview === undefined) continue;
        chunks.push(`--- untracked ${safe} ---\n${preview}`);
      }
    }
    return boundDiff(chunks.join('\n\n'));
  } catch {
    return {};
  }
}

function toUserPrompt(request: BlockingExtensionUiRequest): SessionUserPrompt {
  const prompt: SessionUserPrompt = { requestId: request.id, method: request.method };
  if (request.title !== undefined) prompt.title = request.title;
  if (request.message !== undefined) prompt.message = request.message;
  if (request.options !== undefined && request.options.length > 0) prompt.options = [...request.options];
  return prompt;
}

function toPromptImages(images: Array<{ data: string; mimeType: string }> | undefined): PromptImage[] | undefined {
  if (images === undefined || images.length === 0) return undefined;
  return images.map((image) => ({ type: 'image', data: image.data, mimeType: image.mimeType }));
}

function nextActionFor(status: SessionStatus, method?: SessionUserPrompt['method']): string {
  if (status === 'needs_advice') {
    return 'Read adviceRequest (question, error, recentToolCalls, and diff). Diagnose the blocker and call agent_submit_advice with sessionId, requestId, and advice. Do not ask the user unless the blocker is a product decision or an approval.';
  }
  if (status === 'awaiting_user_input') {
    if (method === 'confirm') {
      return 'Ask the user to approve or deny, then call agent_submit_user_reply with confirmed true or false.';
    }
    if (method === 'select') {
      return 'Ask the user to choose one option, then call agent_submit_user_reply with reply set to that option.';
    }
    return 'Ask the user for a reply, then call agent_submit_user_reply with reply.';
  }
  if (status === 'completed') {
    return 'Review modifiedFiles and summary. Call agent_send_message to continue, or agent_cancel_session when finished.';
  }
  if (status === 'failed') {
    return 'The turn failed. Inspect error, then start a new session or call agent_cancel_session.';
  }
  if (status === 'cancelled') return 'Session cancelled. Start a new session to continue the work.';
  return 'Wait for the current turn to finish, then call agent_get_session.';
}

async function readModifiedFiles(logPath: string): Promise<string[]> {
  let text: string;
  try {
    text = await readFile(logPath, 'utf8');
  } catch (error) {
    if (isEnoent(error)) return [];
    throw new AppError('INTERNAL_ERROR', 'Unable to read the modified-files log.', { path: logPath });
  }
  const seen = new Set<string>();
  const files: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    files.push(trimmed);
  }
  return files;
}

function maxAdviceFromEnv(): number {
  return envLimit(process.env.AGENT_PI_MAX_ADVICE_CALLS, 3);
}

function envLimit(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) return fallback;
  return parsed;
}

function boundDiff(text: string): { diff?: string; diffTruncated?: boolean } {
  const trimmed = text.trim();
  if (trimmed.length === 0) return {};
  if (trimmed.length <= MAX_ADVICE_DIFF_CHARS) return { diff: trimmed };
  const notice = '\n... diff truncated ...';
  return {
    diff: `${trimmed.slice(0, MAX_ADVICE_DIFF_CHARS - notice.length)}${notice}`,
    diffTruncated: true,
  };
}

function safeRelative(file: string): string | undefined {
  const normalized = file.replaceAll('\\', '/').trim().replace(/^\.\//, '');
  if (normalized.length === 0 || normalized === '.') return undefined;
  if (normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)) return undefined;
  const parts = normalized.split('/');
  if (parts.some((part) => part.length === 0 || part === '.' || part === '..')) return undefined;
  return parts.join('/');
}

function porcelainPath(value: string): string | undefined {
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      return typeof parsed === 'string' && parsed.length > 0 ? parsed : undefined;
    } catch {
      return undefined;
    }
  }
  return trimmed;
}

function runGit(cwd: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      'git',
      ['-c', 'color.ui=never', ...args],
      { cwd, timeout: DIFF_TIMEOUT_MS, maxBuffer: DIFF_MAX_BUFFER, encoding: 'utf8' },
      (error, stdout) => {
        const text = typeof stdout === 'string' ? stdout : '';
        if (error === null) {
          resolve(text);
          return;
        }
        if (error.code === 1 || text.length > 0) {
          resolve(text);
          return;
        }
        resolve(undefined);
      },
    );
  });
}

async function readCapped(file: string, maxChars: number, workspaceRoot: string): Promise<string | undefined> {
  const absolute = path.resolve(file);
  const relative = path.relative(workspaceRoot, absolute);
  if (relative.startsWith('..') || path.isAbsolute(relative)) return undefined;
  let handle: FileHandle | undefined;
  try {
    handle = await open(absolute, 'r');
    const buffer = Buffer.alloc(maxChars);
    const { bytesRead } = await handle.read(buffer, 0, maxChars, 0);
    if (bytesRead === 0) return '';
    const text = buffer.subarray(0, bytesRead).toString('utf8');
    if (text.includes('\0')) return undefined;
    return text;
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function shellModeFromEnv(): ShellMode {
  const value = process.env.AGENT_PI_SHELL_MODE;
  if (value === 'disabled' || value === 'readonly' || value === 'workspace') return value;
  return 'workspace';
}

function mapError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  if (error instanceof WorkspaceJailError) return new AppError('VALIDATION_ERROR', error.message);
  return new AppError('INTERNAL_ERROR', errorText(error));
}

function errorText(error: unknown): string {
  return error instanceof Error && error.message.length > 0 ? error.message : String(error);
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}
