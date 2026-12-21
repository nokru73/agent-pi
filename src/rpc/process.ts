import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { access, constants, mkdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildBwrapArgs } from '../security/bash-policy.js';
import type { ShellMode } from '../security/bash-policy.js';
import type { Logger } from '../mcp/logger.js';
import { AppError } from '../mcp/responses.js';
import { resolvePiAgentDir, resolvePiBin } from '../pi-config/models.js';
import {
  agentEndWillRetry,
  asRpcResponse,
  assistantTextFromEvent,
  classifyUiRequest,
  conciseText,
  createJsonlParser,
  isRecord,
  modelRefFromUnknown,
  usageFromEvent,
  type AbortCommand,
  type AdviceUiRequest,
  type BlockingExtensionUiRequest,
  type ExtensionUiResponse,
  type GetStateCommand,
  type PromptCommand,
  type PromptImage,
  type RpcCommand,
  type RpcResponse,
  type SessionModelRef,
  type SessionUsage,
  type SetModelCommand,
} from './protocol.js';

const FILE_TOOLS = ['read', 'edit', 'write', 'grep', 'find', 'ls'] as const;

/**
 * Pi's `--tools` flag is an allowlist. Extension tools omitted here are hidden,
 * including `ask_user`, `request_advice`, and the web tools the bridge registers.
 */
function piToolList(shellMode: ShellMode, enableWeb: boolean): string {
  const names: string[] = [...FILE_TOOLS];
  if (shellMode !== 'disabled') names.push('bash');
  names.push('ask_user', 'request_advice');
  if (enableWeb) names.push('web_search', 'web_fetch');
  return names.join(',');
}
const SPAWN_TIMEOUT_MS = 10_000;
const COMMAND_TIMEOUT_MS = 15_000;
const ABORT_GRACE_MS = 200;
const TERM_GRACE_MS = 500;

const liveChildren = new Set<ChildProcess>();

process.on('exit', () => {
  for (const child of liveChildren) {
    if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) continue;
    try {
      child.kill('SIGKILL');
    } catch {
      // The process is already gone.
    }
  }
});

export type SandboxMode = 'auto' | 'bwrap' | 'none';
export type SandboxBackend = 'bwrap' | 'none';

export interface PiSpawnPlanInput {
  piBin: string;
  extensionPath: string;
  workspaceRootReal: string;
  agentDirReal: string;
  shellMode: ShellMode;
  provider?: string;
  modelId?: string;
  enableWeb: boolean;
  webConfigPath: string;
  modifiedFilesLog: string;
  forwardAgentDir: boolean;
  sandboxedWith: SandboxBackend;
  bwrapBin?: string;
  baseEnv: NodeJS.ProcessEnv;
  maxAdviceCalls?: number;
}

export interface PiSpawnPlan {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  sandboxedWith: SandboxBackend;
}

export type TurnOutcome =
  | { outcome: 'awaiting_user_input'; uiRequest: BlockingExtensionUiRequest }
  | { outcome: 'needs_advice'; adviceRequest: AdviceUiRequest }
  | { outcome: 'completed' }
  | { outcome: 'failed'; error: string };

export interface TurnProgressEvent {
  message: string;
  toolCallCount: number;
}

export type TurnProgressCallback = (event: TurnProgressEvent) => void;

export interface PiRpcProcessOptions {
  sessionId: string;
  workspaceRootReal: string;
  shellMode: ShellMode;
  enableWeb: boolean;
  webConfigPath: string;
  sandboxMode: SandboxMode;
  logger: Logger;
  provider?: string;
  modelId?: string;
  piBin?: string;
  agentDir?: string;
  extensionPath?: string;
  bwrapBin?: string;
  /** When set, skip the live user-namespace probe and use this result. */
  bwrapAvailable?: boolean;
  defaultTurnTimeoutMs?: number;
  /** Advice pauses allowed for this Pi process. Forwarded as AGENT_PI_MAX_ADVICE_CALLS. */
  maxAdviceCalls?: number;
}

interface PendingCommand {
  command: string;
  resolve: (response: RpcResponse) => void;
  reject: (error: Error) => void;
}

interface ActiveTurn {
  kind: 'prompt' | 'ui';
  promptId?: string;
  promptSettled: boolean;
  promptSucceeded: boolean;
  agentEnded: boolean;
  timeoutMs: number;
  timer: NodeJS.Timeout;
  resolve: (outcome: TurnOutcome) => void;
  onProgress?: TurnProgressCallback;
}

let bwrapProbe: Promise<boolean> | undefined;

export function readSandboxMode(override?: string): SandboxMode {
  const value = (override ?? process.env.AGENT_PI_SANDBOX ?? 'auto').trim();
  if (value === 'bwrap' || value === 'none' || value === 'auto') return value;
  return 'auto';
}

/** One user-namespace probe for the life of the process. Never rejects. */
export function probeBwrapOnce(bin?: string): Promise<boolean> {
  bwrapProbe ??= runBwrapProbe(bin).catch(() => false);
  return bwrapProbe;
}

export function defaultBridgeExtensionPath(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const located =
    path.basename(path.dirname(here)) === 'src'
      ? path.resolve(here, '../../dist/pi-extension/agent-pi-bridge.js')
      : path.resolve(here, '../pi-extension/agent-pi-bridge.js');
  if (existsSync(located)) return located;
  const fromCwd = path.resolve(process.cwd(), 'dist/pi-extension/agent-pi-bridge.js');
  if (existsSync(fromCwd)) return fromCwd;
  return located;
}

export function buildPiSpawnPlan(input: PiSpawnPlanInput): PiSpawnPlan {
  const piArgs = ['--mode', 'rpc', '--no-session', '-e', input.extensionPath];
  if (input.provider !== undefined && input.provider.length > 0) {
    piArgs.push('--provider', input.provider);
  }
  if (input.modelId !== undefined && input.modelId.length > 0) {
    piArgs.push('--model', input.modelId);
  }
  piArgs.push('--tools', piToolList(input.shellMode, input.enableWeb));

  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(input.baseEnv)) {
    if (typeof value === 'string') env[key] = value;
  }
  env.AGENT_PI_SESSION_WORKSPACE = input.workspaceRootReal;
  env.AGENT_PI_SESSION_SHELL_MODE = input.shellMode;
  env.AGENT_PI_SESSION_ENABLE_WEB = input.enableWeb ? 'true' : 'false';
  env.AGENT_PI_WEB_CONFIG_PATH = input.webConfigPath;
  env.AGENT_PI_MODIFIED_FILES_LOG = input.modifiedFilesLog;
  env.AGENT_PI_MAX_ADVICE_CALLS = String(input.maxAdviceCalls ?? envLimit(env.AGENT_PI_MAX_ADVICE_CALLS, 3));
  if (env.AGENT_PI_STUCK_REPEAT_THRESHOLD === undefined || env.AGENT_PI_STUCK_REPEAT_THRESHOLD.trim() === '') {
    env.AGENT_PI_STUCK_REPEAT_THRESHOLD = '3';
  }
  if (env.AGENT_PI_STUCK_ERROR_THRESHOLD === undefined || env.AGENT_PI_STUCK_ERROR_THRESHOLD.trim() === '') {
    env.AGENT_PI_STUCK_ERROR_THRESHOLD = '4';
  }
  if (input.forwardAgentDir) {
    env.PI_CODING_AGENT_DIR = input.agentDirReal;
  }

  if (input.sandboxedWith === 'bwrap') {
    return {
      command: input.bwrapBin ?? 'bwrap',
      args: buildBwrapArgs({
        workspaceRootReal: input.workspaceRootReal,
        agentDirReal: input.agentDirReal,
        command: input.piBin,
        args: piArgs,
      }),
      env,
      cwd: input.workspaceRootReal,
      sandboxedWith: 'bwrap',
    };
  }

  return {
    command: input.piBin,
    args: piArgs,
    env,
    cwd: input.workspaceRootReal,
    sandboxedWith: 'none',
  };
}

export class PiRpcProcess {
  readonly sessionId: string;
  readonly workspaceRootReal: string;
  readonly modifiedFilesLog: string;
  sandboxedWith: SandboxBackend = 'none';
  model?: SessionModelRef;
  summary?: string;
  usage?: SessionUsage;
  private toolIds = new Set<string>();
  private anonStarts = 0;
  private anonEnds = 0;
  private draft = '';
  private readonly logger: Logger;
  private readonly options: PiRpcProcessOptions;
  private child?: ChildProcess;
  private spawned = false;
  private filesLogRemoved = false;
  private activeTurn?: ActiveTurn;
  private readonly pending = new Map<string, PendingCommand>();
  private abortPromise?: Promise<void>;
  private logAllocated = false;

  private constructor(options: PiRpcProcessOptions, modifiedFilesLog: string) {
    this.options = options;
    this.sessionId = options.sessionId;
    this.workspaceRootReal = options.workspaceRootReal;
    this.logger = options.logger;
    this.modifiedFilesLog = modifiedFilesLog;
  }

  static async start(options: PiRpcProcessOptions): Promise<PiRpcProcess> {
    const sandboxedWith = await decideSandbox(options);
    const agentDirReal = await resolveAgentDir(options.agentDir);
    if (sandboxedWith === 'bwrap') {
      await mkdir(agentDirReal, { recursive: true });
    }
    const modifiedFilesLog = await allocateModifiedLog(options.sessionId, sandboxedWith, agentDirReal);
    const proc = new PiRpcProcess(options, modifiedFilesLog);
    proc.logAllocated = true;
    proc.sandboxedWith = sandboxedWith;
    try {
      await proc.spawn(agentDirReal, sandboxedWith);
    } catch (error) {
      await proc.abort().catch(() => undefined);
      throw error;
    }
    return proc;
  }

  get toolCallCount(): number {
    return this.toolIds.size + Math.max(this.anonStarts, this.anonEnds);
  }

  get isAlive(): boolean {
    const child = this.child;
    return this.spawned && child !== undefined && child.exitCode === null && child.signalCode === null;
  }

  get logRemoved(): boolean {
    return this.filesLogRemoved;
  }

  async setModel(provider: string, modelId: string): Promise<SessionModelRef> {
    const command: SetModelCommand = { id: commandId(), type: 'set_model', provider, modelId };
    const response = await this.sendCommand(command, COMMAND_TIMEOUT_MS);
    if (!response.success) {
      throw new AppError('PI_RPC_ERROR', response.error ?? 'Pi rejected set_model.');
    }
    this.model = modelRefFromUnknown(response.data) ?? { provider, modelId };
    return this.model;
  }

  async refreshModelFromState(): Promise<SessionModelRef | undefined> {
    const command: GetStateCommand = { id: commandId(), type: 'get_state' };
    try {
      const response = await this.sendCommand(command, COMMAND_TIMEOUT_MS);
      if (!response.success) return this.model;
      const model = modelRefFromUnknown(response.data);
      if (model !== undefined) this.model = model;
      return this.model;
    } catch (error) {
      this.logger.warn(`[${this.sessionId}] get_state failed`, {
        sessionId: this.sessionId,
        message: errorText(error),
      });
      return this.model;
    }
  }

  prompt(
    message: string,
    images: PromptImage[] | undefined,
    timeoutMs: number,
    onProgress?: TurnProgressCallback,
  ): Promise<TurnOutcome> {
    const id = commandId();
    const outcome = this.beginTurn(
      { kind: 'prompt', promptId: id, promptSettled: false, promptSucceeded: false, onProgress },
      timeoutMs,
    );
    const command: PromptCommand = { id, type: 'prompt', message };
    if (images !== undefined && images.length > 0) command.images = images;
    try {
      this.write(command);
    } catch (error) {
      this.finishTurn({ outcome: 'failed', error: errorText(error) });
    }
    return outcome;
  }

  respondToUi(
    response: ExtensionUiResponse,
    timeoutMs: number,
    onProgress?: TurnProgressCallback,
  ): Promise<TurnOutcome> {
    const outcome = this.beginTurn({ kind: 'ui', promptSettled: true, promptSucceeded: true, onProgress }, timeoutMs);
    try {
      this.write(response);
    } catch (error) {
      this.finishTurn({ outcome: 'failed', error: errorText(error) });
    }
    return outcome;
  }

  abort(): Promise<void> {
    this.abortPromise ??= this.abortInner();
    return this.abortPromise;
  }

  private async spawn(agentDirReal: string, sandboxedWith: SandboxBackend): Promise<void> {
    const piBin = await resolveExecutable(this.options.piBin ?? (await resolvePiBin()));
    const extensionPath = this.options.extensionPath ?? defaultBridgeExtensionPath();
    try {
      await access(extensionPath, constants.R_OK);
    } catch {
      throw new AppError('PI_UNAVAILABLE', `Pi bridge extension is missing: ${extensionPath}`);
    }

    const bwrapBin =
      sandboxedWith === 'bwrap' ? path.resolve(this.options.bwrapBin ?? (await requireBwrapBin())) : undefined;
    const forwardAgentDir = customAgentDirRequested();
    const plan = buildPiSpawnPlan({
      piBin,
      extensionPath,
      workspaceRootReal: this.workspaceRootReal,
      agentDirReal,
      shellMode: this.options.shellMode,
      provider: this.options.provider,
      modelId: this.options.modelId,
      enableWeb: this.options.enableWeb,
      webConfigPath: this.options.webConfigPath,
      modifiedFilesLog: this.modifiedFilesLog,
      forwardAgentDir,
      sandboxedWith,
      bwrapBin,
      baseEnv: process.env,
      maxAdviceCalls: this.options.maxAdviceCalls,
    });

    const child = spawn(plan.command, plan.args, {
      cwd: plan.cwd,
      env: plan.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.child = child;
    liveChildren.add(child);
    if (child.stdin === null || child.stdout === null || child.stderr === null) {
      throw new AppError('PI_UNAVAILABLE', 'Failed to open Pi stdio pipes.');
    }

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    const parser = createJsonlParser(
      (value) => this.onRecord(value),
      (line) => {
        this.logger.warn(`[${this.sessionId}] ignored malformed Pi stdout`, {
          sessionId: this.sessionId,
          line: clip(line),
        });
      },
    );
    child.stdout.on('data', (chunk: string) => {
      parser.push(chunk);
    });
    child.stdout.on('end', () => {
      parser.flush();
    });
    child.stdout.on('error', (error) => {
      this.logger.warn(`[${this.sessionId}] pi stdout error`, { sessionId: this.sessionId, message: error.message });
    });

    let stderrBuffer = '';
    child.stderr.on('data', (chunk: string) => {
      stderrBuffer += chunk;
      let newlineAt = stderrBuffer.indexOf('\n');
      while (newlineAt !== -1) {
        const line = stderrBuffer.slice(0, newlineAt).replace(/\r$/, '');
        stderrBuffer = stderrBuffer.slice(newlineAt + 1);
        if (line.trim().length > 0) {
          this.logger.info(`[${this.sessionId}] ${clip(line)}`, { sessionId: this.sessionId });
        }
        newlineAt = stderrBuffer.indexOf('\n');
      }
    });
    child.stderr.on('error', (error) => {
      this.logger.warn(`[${this.sessionId}] pi stderr error`, { sessionId: this.sessionId, message: error.message });
    });
    child.stdin.on('error', (error) => {
      this.logger.debug(`[${this.sessionId}] pi stdin closed`, { sessionId: this.sessionId, message: error.message });
    });

    child.on('error', (error) => {
      if (!this.spawned) return;
      this.logger.error(`[${this.sessionId}] pi process error`, { sessionId: this.sessionId, message: error.message });
      if (this.activeTurn) this.finishTurn({ outcome: 'failed', error: `Pi process error: ${error.message}` });
    });
    child.on('exit', (code, signal) => {
      liveChildren.delete(child);
      this.rejectPending(new AppError('PI_UNAVAILABLE', 'Pi subprocess exited.'));
      if (this.activeTurn) {
        this.finishTurn({
          outcome: 'failed',
          error: `Pi subprocess exited unexpectedly (${signal ?? code ?? 'unknown'}).`,
        });
      }
      if (stderrBuffer.trim().length > 0) {
        this.logger.info(`[${this.sessionId}] ${clip(stderrBuffer.trim())}`, { sessionId: this.sessionId });
        stderrBuffer = '';
      }
    });

    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new AppError('PI_UNAVAILABLE', 'Timed out starting Pi.'));
      }, SPAWN_TIMEOUT_MS);
      child.once('spawn', () => {
        this.spawned = true;
        clearTimeout(timer);
        resolve();
      });
      child.once('error', (error) => {
        if (this.spawned) return;
        clearTimeout(timer);
        reject(new AppError('PI_UNAVAILABLE', `Unable to start Pi: ${error.message}`));
      });
    });

    this.logger.info(`[${this.sessionId}] pi spawned`, {
      sessionId: this.sessionId,
      pid: child.pid,
      sandboxedWith,
    });
  }

  private beginTurn(
    partial: Pick<ActiveTurn, 'kind' | 'promptId' | 'promptSettled' | 'promptSucceeded' | 'onProgress'>,
    timeoutMs: number,
  ): Promise<TurnOutcome> {
    if (!this.isAlive) {
      return Promise.resolve({ outcome: 'failed', error: 'Pi subprocess is not running.' });
    }
    if (this.activeTurn) {
      this.finishTurn({ outcome: 'failed', error: 'Pi turn was interrupted.' });
    }
    this.draft = '';
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.finishTurn({ outcome: 'failed', error: `Turn timed out after ${timeoutMs}ms.` });
        try {
          const abort: AbortCommand = { id: commandId(), type: 'abort' };
          this.write(abort);
        } catch {
          // The process may already be closed.
        }
      }, timeoutMs);
      this.activeTurn = {
        ...partial,
        agentEnded: false,
        timeoutMs,
        timer,
        resolve,
      };
    });
  }

  private finishTurn(outcome: TurnOutcome): void {
    const turn = this.activeTurn;
    if (turn === undefined) return;
    this.activeTurn = undefined;
    clearTimeout(turn.timer);
    if (outcome.outcome === 'completed' && this.summary === undefined && this.draft.trim().length > 0) {
      this.summary = conciseText(this.draft);
    }
    turn.resolve(outcome);
  }

  private maybeComplete(): void {
    const turn = this.activeTurn;
    if (turn === undefined || !turn.agentEnded) return;
    if (turn.kind === 'prompt' && (!turn.promptSettled || !turn.promptSucceeded)) return;
    this.finishTurn({ outcome: 'completed' });
  }

  private onRecord(value: unknown): void {
    if (!isRecord(value) || typeof value.type !== 'string') {
      this.logger.warn(`[${this.sessionId}] ignored non-object Pi stdout`, { sessionId: this.sessionId });
      return;
    }
    if (value.type === 'response') {
      this.onResponse(value);
      return;
    }
    const ui = classifyUiRequest(value);
    if (ui?.kind === 'advice') {
      if (this.activeTurn === undefined) {
        this.logger.warn(`[${this.sessionId}] extension ui advice with no active turn`, {
          sessionId: this.sessionId,
          requestId: ui.request.id,
        });
        return;
      }
      this.finishTurn({ outcome: 'needs_advice', adviceRequest: ui.request });
      return;
    }
    if (ui?.kind === 'blocking') {
      if (this.activeTurn === undefined) {
        this.logger.warn(`[${this.sessionId}] extension ui ${ui.request.method} with no active turn`, {
          sessionId: this.sessionId,
          requestId: ui.request.id,
        });
        return;
      }
      this.finishTurn({ outcome: 'awaiting_user_input', uiRequest: ui.request });
      return;
    }
    if (ui?.kind === 'passive') {
      const message = typeof value.message === 'string' ? value.message : undefined;
      this.logger.info(`[${this.sessionId}] extension ui ${ui.method}`, {
        sessionId: this.sessionId,
        method: ui.method,
        ...(message !== undefined ? { message: clip(message) } : {}),
      });
      if (message !== undefined && message.trim().length > 0) {
        this.emitProgress(conciseText(message, 200));
      }
      return;
    }
    this.onSessionEvent(value);
  }

  private onResponse(value: Record<string, unknown>): void {
    const response = asRpcResponse(value);
    if (response === undefined) return;
    if (response.id !== undefined) {
      const pending = this.pending.get(response.id);
      if (pending !== undefined) {
        this.pending.delete(response.id);
        pending.resolve(response);
      }
    }
    const turn = this.activeTurn;
    if (turn === undefined || turn.kind !== 'prompt' || turn.promptSettled) return;
    if (response.command !== 'prompt' && response.command !== '') return;
    if (turn.promptId !== undefined && response.id !== undefined && response.id !== turn.promptId) return;
    turn.promptSettled = true;
    turn.promptSucceeded = response.success;
    if (!response.success) {
      this.finishTurn({ outcome: 'failed', error: response.error ?? 'Pi rejected the prompt.' });
      return;
    }
    this.maybeComplete();
  }

  private onSessionEvent(value: Record<string, unknown>): void {
    const type = value.type;
    if (type === 'tool_execution_start' || type === 'tool_execution_end') {
      const id = typeof value.toolCallId === 'string' && value.toolCallId.length > 0 ? value.toolCallId : undefined;
      if (id !== undefined) this.toolIds.add(id);
      else if (type === 'tool_execution_start') this.anonStarts += 1;
      else this.anonEnds += 1;
      const toolName = typeof value.toolName === 'string' && value.toolName.length > 0 ? value.toolName : undefined;
      if (type === 'tool_execution_start') {
        this.emitProgress(toolName !== undefined ? `Running tool: ${toolName}` : 'Running tool');
      } else {
        this.emitProgress(toolName !== undefined ? `Finished tool: ${toolName}` : 'Finished tool');
      }
    }

    if (type === 'message_update' && isRecord(value.assistantMessageEvent)) {
      const event = value.assistantMessageEvent;
      if (event.type === 'text_delta' && typeof event.delta === 'string') this.draft += event.delta;
    }

    if (
      type === 'message_end' ||
      type === 'message_update' ||
      type === 'turn_end' ||
      type === 'agent_end' ||
      type === 'message_start'
    ) {
      const text = assistantTextFromEvent(value);
      if (text !== undefined) this.summary = conciseText(text);
      const usage = usageFromEvent(value);
      if (usage !== undefined) this.usage = usage;
    }

    if (type === 'agent_end') {
      if (agentEndWillRetry(value)) return;
      if (this.activeTurn === undefined) return;
      this.activeTurn.agentEnded = true;
      this.maybeComplete();
    }
  }

  private emitProgress(message: string): void {
    const callback = this.activeTurn?.onProgress;
    if (callback === undefined) return;
    try {
      callback({ message, toolCallCount: this.toolCallCount });
    } catch {
      // Progress notification failures never fail the Pi turn.
    }
  }

  private sendCommand(command: SetModelCommand | GetStateCommand, timeoutMs: number): Promise<RpcResponse> {
    if (!this.isAlive) return Promise.reject(new AppError('PI_UNAVAILABLE', 'Pi subprocess is not running.'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(command.id);
        reject(new AppError('PI_RPC_ERROR', `Timed out waiting for ${command.type}.`));
      }, timeoutMs);
      this.pending.set(command.id, {
        command: command.type,
        resolve: (response) => {
          clearTimeout(timer);
          resolve(response);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
      try {
        this.write(command);
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(command.id);
        reject(error instanceof Error ? error : new AppError('PI_UNAVAILABLE', errorText(error)));
      }
    });
  }

  private rejectPending(error: Error): void {
    const waiters = [...this.pending.values()];
    this.pending.clear();
    for (const waiter of waiters) waiter.reject(error);
  }

  private write(command: RpcCommand): void {
    const stdin = this.child?.stdin;
    if (stdin === undefined || stdin === null || stdin.destroyed || !stdin.writable) {
      throw new AppError('PI_UNAVAILABLE', 'Pi stdin is closed.');
    }
    stdin.write(`${JSON.stringify(command)}\n`);
  }

  private async abortInner(): Promise<void> {
    this.finishTurn({ outcome: 'failed', error: 'Pi subprocess was aborted.' });
    const child = this.child;
    if (child !== undefined && this.isAlive && child.stdin !== null && child.stdin.writable) {
      try {
        const abort: AbortCommand = { id: commandId(), type: 'abort' };
        child.stdin.write(`${JSON.stringify(abort)}\n`);
      } catch {
        // stdin may already be closed
      }
      await delay(ABORT_GRACE_MS);
    }
    if (child !== undefined && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGTERM');
      } catch {
        // already exited
      }
      const exited = await waitForExit(child, TERM_GRACE_MS);
      if (!exited && child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // already exited
        }
        await waitForExit(child, TERM_GRACE_MS);
      }
    }
    if (child !== undefined) liveChildren.delete(child);
    if (this.logAllocated && !this.filesLogRemoved) {
      this.filesLogRemoved = true;
      await rm(this.modifiedFilesLog, { force: true }).catch(() => undefined);
    }
  }
}

async function decideSandbox(options: PiRpcProcessOptions): Promise<SandboxBackend> {
  const mode = options.sandboxMode;
  if (mode === 'none') return 'none';
  const available = options.bwrapAvailable ?? (await probeBwrapOnce(options.bwrapBin));
  if (!available) {
    if (mode === 'bwrap') {
      throw new AppError(
        'PI_UNAVAILABLE',
        'bwrap sandbox was requested but bwrap or user namespaces are unavailable.',
      );
    }
    return 'none';
  }
  return 'bwrap';
}

async function resolveAgentDir(override?: string): Promise<string> {
  const configured = override !== undefined && override.trim() !== '' ? override : resolvePiAgentDir();
  try {
    return await realpath(configured);
  } catch {
    return path.resolve(configured);
  }
}

async function resolveExecutable(bin: string): Promise<string> {
  const candidate = path.isAbsolute(bin) || bin.includes(path.sep) ? path.resolve(bin) : await findOnPath(bin);
  if (candidate === undefined) {
    throw new AppError('PI_UNAVAILABLE', `Pi binary is not executable: ${bin}`);
  }
  try {
    const info = await stat(candidate);
    if (!info.isFile()) throw new Error('not a file');
    await access(candidate, constants.X_OK);
  } catch {
    throw new AppError('PI_UNAVAILABLE', `Pi binary is not executable: ${bin}`);
  }
  return candidate;
}

async function allocateModifiedLog(sessionId: string, sandboxedWith: SandboxBackend, agentDirReal: string): Promise<string> {
  // bwrap mounts a fresh tmpfs on /tmp, so the log must live on a read-write bind
  // (the agent dir) or the host cannot see the paths the extension records.
  const file =
    sandboxedWith === 'bwrap'
      ? path.join(agentDirReal, 'agent-pi-sessions', `${sessionId}.log`)
      : path.join(os.tmpdir(), `agent-pi-${sessionId}.log`);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, '', { mode: 0o600 });
  return file;
}

function customAgentDirRequested(): boolean {
  const value = process.env.AGENT_PI_PI_AGENT_DIR;
  return value !== undefined && value.trim().length > 0;
}

async function requireBwrapBin(): Promise<string> {
  const found = await findOnPath('bwrap');
  if (found === undefined) throw new AppError('PI_UNAVAILABLE', 'bwrap was not found on PATH.');
  return found;
}

async function runBwrapProbe(explicitBin?: string): Promise<boolean> {
  if (process.platform !== 'linux') return false;
  const bin = explicitBin ?? (await findOnPath('bwrap'));
  if (bin === undefined) return false;
  const trueBin = existsSync('/bin/true') ? '/bin/true' : '/usr/bin/true';
  const args = buildBwrapArgs({
    workspaceRootReal: os.tmpdir(),
    agentDirReal: os.tmpdir(),
    command: trueBin,
    args: [],
  });
  return new Promise((resolve) => {
    const child = spawn(bin, args, { stdio: 'ignore' });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve(false);
    }, 3_000);
    child.once('error', () => {
      clearTimeout(timer);
      resolve(false);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code === 0);
    });
  });
}

async function findOnPath(bin: string): Promise<string | undefined> {
  const pathEnv = process.env.PATH ?? '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (dir.length === 0) continue;
    const candidate = path.join(dir, bin);
    try {
      const info = await stat(candidate);
      if (!info.isFile()) continue;
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // try the next directory
    }
  }
  return undefined;
}

function envLimit(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) return fallback;
  return parsed;
}

function commandId(): string {
  return `cmd_${randomUUID()}`;
}

function clip(text: string): string {
  return text.length > 4_000 ? `${text.slice(0, 4_000)}...` : text;
}

function errorText(error: unknown): string {
  return error instanceof Error && error.message.length > 0 ? error.message : String(error);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function waitForExit(child: ChildProcess, ms: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.off('exit', onExit);
      resolve(false);
    }, ms);
    const onExit = (): void => {
      clearTimeout(timer);
      resolve(true);
    };
    child.once('exit', onExit);
  });
}
