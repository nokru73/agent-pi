import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { access, constants, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import * as z from 'zod/v4';
import { AppError } from '../mcp/responses.js';

const VERSION_TIMEOUT_MS = 5_000;

export const upsertModelInputSchema = z.object({
  providerId: z.string().min(1),
  modelId: z.string().min(1),
  name: z.string().min(1).optional(),
  url: z.string().min(1),
  port: z.number().int().min(1).max(65535).optional(),
  apiPath: z.string().min(1).optional(),
  protocol: z.enum(['openai', 'anthropic']),
  supportsVision: z.boolean().optional(),
  reasoning: z.boolean().optional(),
  contextWindow: z.number().int().positive().optional(),
  maxTokens: z.number().int().positive().optional(),
  apiKey: z.string().min(1).optional(),
  headers: z.record(z.string(), z.string()).optional(),
});

export type UpsertModelInput = z.infer<typeof upsertModelInputSchema>;

export type ModelApi = 'openai-completions' | 'anthropic-messages';

export interface ModelSummary {
  id: string;
  name?: string;
  supportsVision: boolean;
  reasoning: boolean;
  contextWindow?: number;
  maxTokens?: number;
}

export interface ProviderSummary {
  providerId: string;
  baseUrl?: string;
  api?: string;
  hasApiKey: boolean;
  models: ModelSummary[];
}

export interface UpsertModelResult {
  providerId: string;
  modelId: string;
  baseUrl: string;
  api: ModelApi;
  hasApiKey: boolean;
  model: ModelSummary;
}

export interface PiHealth {
  ok: boolean;
  piBin: string;
  version?: string;
  agentDir: string;
  modelsJsonExists: boolean;
  providerCount: number;
  modelCount: number;
  error?: string;
}

interface ModelsInspection {
  modelsJsonExists: boolean;
  providerCount: number;
  modelCount: number;
  error?: string;
}

function envValue(name: string): string | undefined {
  const value = process.env[name];
  if (value === undefined || value.trim().length === 0) return undefined;
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isEnoent(error: unknown): boolean {
  return isRecord(error) && error.code === 'ENOENT';
}

function errorText(error: unknown): string {
  return error instanceof Error && error.message.length > 0 ? error.message : String(error);
}

function firstLine(text: string): string {
  const line = text.trim().split(/\r?\n/, 1)[0];
  return line?.trim() ?? '';
}

export function resolvePiAgentDir(): string {
  return envValue('AGENT_PI_PI_AGENT_DIR') ?? path.join(os.homedir(), '.pi', 'agent');
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return false;
    await access(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function findOnPath(bin: string): Promise<string | undefined> {
  const pathEnv = process.env.PATH ?? '';
  for (const dir of pathEnv.split(path.delimiter)) {
    if (dir.length === 0) continue;
    const candidate = path.join(dir, bin);
    if (await isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

export async function resolvePiBin(): Promise<string> {
  const configured = envValue('AGENT_PI_PI_BIN');
  if (configured !== undefined) return configured;
  const fromPath = await findOnPath('pi');
  if (fromPath !== undefined) return fromPath;
  return path.join(os.homedir(), '.local', 'bin', 'pi');
}

function apiForProtocol(protocol: UpsertModelInput['protocol']): ModelApi {
  return protocol === 'openai' ? 'openai-completions' : 'anthropic-messages';
}

function buildBaseUrl(url: string, port?: number, apiPath?: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new AppError('VALIDATION_ERROR', 'url must be an absolute http(s) URL', { url });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new AppError('VALIDATION_ERROR', 'url must use http or https', { url });
  }
  if (port !== undefined) parsed.port = String(port);

  if (apiPath !== undefined && apiPath.length > 0) {
    const suffix = `/${apiPath}`.replace(/\/{2,}/g, '/').replace(/\/+$/, '') || '/';
    const current = parsed.pathname.replace(/\/+$/, '');
    if (current.length === 0 || current === '/') {
      parsed.pathname = suffix;
    } else if (suffix === '/' || current === suffix || current.endsWith(suffix)) {
      parsed.pathname = current;
    } else {
      parsed.pathname = `${current}${suffix}`.replace(/\/{2,}/g, '/');
    }
  }

  const pathName = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${pathName}${parsed.search}${parsed.hash}`;
}

function modelInput(supportsVision: boolean | undefined): string[] {
  return supportsVision === true ? ['text', 'image'] : ['text'];
}

function supportsVision(input: unknown): boolean {
  return Array.isArray(input) && input.includes('image');
}

function hasApiKey(provider: Record<string, unknown>): boolean {
  return typeof provider.apiKey === 'string' && provider.apiKey.length > 0;
}

function toModelSummary(model: Record<string, unknown>): ModelSummary | undefined {
  if (typeof model.id !== 'string' || model.id.length === 0) return undefined;
  const summary: ModelSummary = {
    id: model.id,
    supportsVision: supportsVision(model.input),
    reasoning: model.reasoning === true,
  };
  if (typeof model.name === 'string') summary.name = model.name;
  if (typeof model.contextWindow === 'number') summary.contextWindow = model.contextWindow;
  if (typeof model.maxTokens === 'number') summary.maxTokens = model.maxTokens;
  return summary;
}

function toProviderSummary(providerId: string, provider: Record<string, unknown>): ProviderSummary {
  const models: ModelSummary[] = [];
  if (Array.isArray(provider.models)) {
    for (const entry of provider.models) {
      if (!isRecord(entry)) continue;
      const summary = toModelSummary(entry);
      if (summary !== undefined) models.push(summary);
    }
  }
  const summary: ProviderSummary = {
    providerId,
    hasApiKey: hasApiKey(provider),
    models,
  };
  if (typeof provider.baseUrl === 'string') summary.baseUrl = provider.baseUrl;
  if (typeof provider.api === 'string') summary.api = provider.api;
  return summary;
}

async function readDocument(filePath: string): Promise<Record<string, unknown> | undefined> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    if (isEnoent(error)) return undefined;
    throw new AppError('INVALID_STATE', 'Unable to read models.json', {
      path: filePath,
      cause: errorText(error),
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new AppError('VALIDATION_ERROR', 'models.json is not valid JSON', { path: filePath });
  }
  if (!isRecord(parsed)) {
    throw new AppError('VALIDATION_ERROR', 'models.json must be a JSON object', { path: filePath });
  }
  if (parsed.providers === undefined) parsed.providers = {};
  if (!isRecord(parsed.providers)) {
    throw new AppError('VALIDATION_ERROR', 'models.json providers must be an object', { path: filePath });
  }
  return parsed;
}

async function writeDocumentAtomic(filePath: string, doc: Record<string, unknown>): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`);
  try {
    await writeFile(tmp, `${JSON.stringify(doc, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    await rename(tmp, filePath);
  } catch (error) {
    await rm(tmp, { force: true });
    throw new AppError('INVALID_STATE', 'Unable to write models.json', {
      path: filePath,
      cause: errorText(error),
    });
  }
}

function countModels(parsed: unknown): Pick<ModelsInspection, 'providerCount' | 'modelCount' | 'error'> {
  if (!isRecord(parsed)) {
    return { providerCount: 0, modelCount: 0, error: 'models.json must be a JSON object' };
  }
  if (parsed.providers === undefined) return { providerCount: 0, modelCount: 0 };
  if (!isRecord(parsed.providers)) {
    return { providerCount: 0, modelCount: 0, error: 'models.json providers must be an object' };
  }
  let modelCount = 0;
  for (const provider of Object.values(parsed.providers)) {
    if (!isRecord(provider) || !Array.isArray(provider.models)) continue;
    modelCount += provider.models.length;
  }
  return { providerCount: Object.keys(parsed.providers).length, modelCount };
}

async function inspectModels(agentDir: string): Promise<ModelsInspection> {
  const filePath = path.join(agentDir, 'models.json');
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    if (isEnoent(error)) {
      return { modelsJsonExists: false, providerCount: 0, modelCount: 0 };
    }
    return {
      modelsJsonExists: false,
      providerCount: 0,
      modelCount: 0,
      error: `unable to read models.json: ${errorText(error)}`,
    };
  }

  try {
    const parsed = JSON.parse(raw) as unknown;
    return { modelsJsonExists: true, ...countModels(parsed) };
  } catch {
    return {
      modelsJsonExists: true,
      providerCount: 0,
      modelCount: 0,
      error: 'models.json is not valid JSON',
    };
  }
}

function readPiVersion(piBin: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      piBin,
      ['--version'],
      { timeout: VERSION_TIMEOUT_MS, encoding: 'utf8', maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          const failure = error as NodeJS.ErrnoException & { killed?: boolean };
          if (failure.killed) {
            reject(new Error(`pi --version timed out after ${VERSION_TIMEOUT_MS}ms`));
            return;
          }
          reject(new Error(firstLine(stderr) || failure.message || 'pi --version failed'));
          return;
        }
        resolve(firstLine(stdout) || firstLine(stderr));
      },
    );
  });
}

export async function checkPiHealth(options: { piBin?: string; agentDir?: string } = {}): Promise<PiHealth> {
  const piBin = options.piBin ?? (await resolvePiBin());
  const agentDir = options.agentDir ?? resolvePiAgentDir();
  const inspected = await inspectModels(agentDir);
  const errors: string[] = [];
  if (inspected.error !== undefined) errors.push(inspected.error);

  const base = {
    piBin,
    agentDir,
    modelsJsonExists: inspected.modelsJsonExists,
    providerCount: inspected.providerCount,
    modelCount: inspected.modelCount,
  };

  if (!(await isExecutableFile(piBin))) {
    errors.push(`pi binary is not executable: ${piBin}`);
    return { ok: false, ...base, error: errors.join('; ') };
  }

  try {
    const version = await readPiVersion(piBin);
    if (version.length === 0) errors.push('pi --version produced no output');
    const error = errors.length > 0 ? errors.join('; ') : undefined;
    return {
      ok: error === undefined,
      ...base,
      ...(version.length > 0 ? { version } : {}),
      ...(error !== undefined ? { error } : {}),
    };
  } catch (error) {
    errors.push(errorText(error));
    return { ok: false, ...base, error: errors.join('; ') };
  }
}

export class PiModelsStore {
  readonly agentDir: string;
  readonly modelsPath: string;

  constructor(agentDir?: string) {
    this.agentDir = agentDir ?? resolvePiAgentDir();
    this.modelsPath = path.join(this.agentDir, 'models.json');
  }

  async listModels(): Promise<ProviderSummary[]> {
    const doc = await readDocument(this.modelsPath);
    if (doc === undefined) return [];
    const providers = doc.providers;
    if (!isRecord(providers)) return [];
    const summaries: ProviderSummary[] = [];
    for (const [providerId, provider] of Object.entries(providers)) {
      if (!isRecord(provider)) continue;
      summaries.push(toProviderSummary(providerId, provider));
    }
    return summaries;
  }

  async upsertModel(input: UpsertModelInput): Promise<UpsertModelResult> {
    const parsed = upsertModelInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new AppError('VALIDATION_ERROR', 'Invalid model configuration', {
        issues: parsed.error.issues.map((issue) => ({
          path: issue.path.map((part) => String(part)).join('.'),
          code: issue.code,
          message: issue.message,
        })),
      });
    }

    const value = parsed.data;
    const doc = (await readDocument(this.modelsPath)) ?? { providers: {} };
    const providers = doc.providers;
    if (!isRecord(providers)) {
      throw new AppError('VALIDATION_ERROR', 'models.json providers must be an object', {
        path: this.modelsPath,
      });
    }

    const existing = providers[value.providerId];
    const provider: Record<string, unknown> = isRecord(existing) ? existing : {};
    if (!isRecord(existing)) providers[value.providerId] = provider;

    provider.baseUrl = buildBaseUrl(value.url, value.port, value.apiPath);
    provider.api = apiForProtocol(value.protocol);
    if (value.apiKey !== undefined) provider.apiKey = value.apiKey;
    if (value.headers !== undefined) {
      const current = isRecord(provider.headers) ? provider.headers : {};
      provider.headers = { ...current, ...value.headers };
    }

    const models = Array.isArray(provider.models) ? provider.models : [];
    if (!Array.isArray(provider.models)) provider.models = models;

    let model: Record<string, unknown> | undefined;
    for (const entry of models) {
      if (isRecord(entry) && entry.id === value.modelId) {
        model = entry;
        break;
      }
    }
    const created = model === undefined;
    if (model === undefined) {
      model = { id: value.modelId };
      models.push(model);
    }

    if (value.name !== undefined) model.name = value.name;
    if (value.reasoning !== undefined) model.reasoning = value.reasoning;
    if (value.contextWindow !== undefined) model.contextWindow = value.contextWindow;
    if (value.maxTokens !== undefined) model.maxTokens = value.maxTokens;
    if (created || value.supportsVision !== undefined) {
      model.input = modelInput(value.supportsVision);
    }

    await writeDocumentAtomic(this.modelsPath, doc);

    const summary = toModelSummary(model);
    if (summary === undefined) {
      throw new AppError('INTERNAL_ERROR', 'Failed to record model');
    }
    const baseUrl = provider.baseUrl;
    if (typeof baseUrl !== 'string') {
      throw new AppError('INTERNAL_ERROR', 'Failed to record model baseUrl');
    }
    return {
      providerId: value.providerId,
      modelId: value.modelId,
      baseUrl,
      api: apiForProtocol(value.protocol),
      hasApiKey: hasApiKey(provider),
      model: summary,
    };
  }
}
