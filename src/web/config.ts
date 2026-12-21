import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { McpServer } from '@modelcontextprotocol/server';
import * as z from 'zod/v4';
import type { Logger } from '../mcp/logger.js';
import { AppError, errorResult, okResult } from '../mcp/responses.js';

export const WEB_PROVIDERS = ['duckduckgo', 'searxng', 'tavily', 'brave'] as const;

export type WebProvider = (typeof WEB_PROVIDERS)[number];

export const DEFAULT_MAX_RESULTS = 5;
export const MAX_RESULTS_CAP = 10;
export const DEFAULT_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_FETCH_CHARS = 12_000;

export const WebConfigSchema = z.object({
  enabled: z.boolean().default(true),
  provider: z.enum(WEB_PROVIDERS).default('duckduckgo'),
  searxngUrl: z.string().min(1).optional(),
  apiKeyEnvVar: z.string().min(1).optional(),
  apiKey: z.string().min(1).optional(),
  maxResults: z.number().int().min(1).max(MAX_RESULTS_CAP).default(DEFAULT_MAX_RESULTS),
  timeoutMs: z.number().int().positive().default(DEFAULT_TIMEOUT_MS),
  maxFetchChars: z.number().int().positive().default(DEFAULT_MAX_FETCH_CHARS),
});

export type WebConfig = z.infer<typeof WebConfigSchema>;

export const webConfigureInputSchema = z.object({
  enabled: z.boolean().optional(),
  provider: z.enum(WEB_PROVIDERS).optional(),
  searxngUrl: z.string().min(1).optional(),
  apiKeyEnvVar: z.string().min(1).optional(),
  apiKey: z.string().min(1).optional(),
  maxResults: z.number().int().min(1).max(MAX_RESULTS_CAP).optional(),
  timeoutMs: z.number().int().positive().optional(),
  maxFetchChars: z.number().int().positive().optional(),
});

export type WebConfigureInput = z.infer<typeof webConfigureInputSchema>;

export interface WebConfigPublic {
  enabled: boolean;
  provider: WebProvider;
  searxngUrl?: string;
  apiKeyEnvVar?: string;
  hasApiKey: boolean;
  maxResults: number;
  timeoutMs: number;
  maxFetchChars: number;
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

function envValue(name: string): string | undefined {
  const value = process.env[name];
  if (value === undefined || value.trim().length === 0) return undefined;
  return value;
}

/** Directory for agent-pi web config. `AGENT_PI_STATE_DIR` overrides `~/.local/state/agent-pi`. */
export function resolveStateDir(): string {
  return envValue('AGENT_PI_STATE_DIR') ?? path.join(os.homedir(), '.local', 'state', 'agent-pi');
}

/** `AGENT_PI_WEB_CONFIG_PATH`, or `web-config.json` inside the state directory. */
export function resolveWebConfigPath(): string {
  return envValue('AGENT_PI_WEB_CONFIG_PATH') ?? path.join(resolveStateDir(), 'web-config.json');
}

export function defaultWebConfig(): WebConfig {
  return WebConfigSchema.parse({});
}

export function effectiveApiKeyEnvVar(config: WebConfig): string | undefined {
  if (config.apiKeyEnvVar !== undefined && config.apiKeyEnvVar.trim().length > 0) {
    return config.apiKeyEnvVar.trim();
  }
  if (config.provider === 'tavily') return 'TAVILY_API_KEY';
  if (config.provider === 'brave') return 'BRAVE_API_KEY';
  return undefined;
}

export function resolveApiKey(config: WebConfig): string | undefined {
  if (config.apiKey !== undefined) {
    const stored = config.apiKey.trim();
    if (stored.length > 0) return stored;
  }
  const envVar = effectiveApiKeyEnvVar(config);
  if (envVar === undefined) return undefined;
  const value = process.env[envVar];
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function hasConfiguredApiKey(config: WebConfig): boolean {
  return resolveApiKey(config) !== undefined;
}

/** Settings safe to return from MCP. `apiKey` is never included. */
export function toPublicConfig(config: WebConfig): WebConfigPublic {
  const apiKeyEnvVar = effectiveApiKeyEnvVar(config);
  const pub: WebConfigPublic = {
    enabled: config.enabled,
    provider: config.provider,
    hasApiKey: hasConfiguredApiKey(config),
    maxResults: config.maxResults,
    timeoutMs: config.timeoutMs,
    maxFetchChars: config.maxFetchChars,
  };
  if (config.searxngUrl !== undefined) pub.searxngUrl = config.searxngUrl;
  if (apiKeyEnvVar !== undefined) pub.apiKeyEnvVar = apiKeyEnvVar;
  return pub;
}

function validationError(error: z.ZodError, filePath?: string): AppError {
  const details: Record<string, unknown> = {
    issues: error.issues.map((issue) => ({
      path: issue.path.map((part) => String(part)).join('.'),
      code: issue.code,
      message: issue.message,
    })),
  };
  if (filePath !== undefined) details.path = filePath;
  return new AppError('VALIDATION_ERROR', 'Invalid web config', details);
}

function parseConfigDocument(raw: string, filePath: string): WebConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new AppError('VALIDATION_ERROR', 'web config is not valid JSON', { path: filePath });
  }
  const result = WebConfigSchema.safeParse(parsed);
  if (!result.success) throw validationError(result.error, filePath);
  return result.data;
}

function serializeConfig(config: WebConfig): Record<string, unknown> {
  const doc: Record<string, unknown> = {
    enabled: config.enabled,
    provider: config.provider,
    maxResults: config.maxResults,
    timeoutMs: config.timeoutMs,
    maxFetchChars: config.maxFetchChars,
  };
  if (config.searxngUrl !== undefined) doc.searxngUrl = config.searxngUrl;
  if (config.apiKeyEnvVar !== undefined) doc.apiKeyEnvVar = config.apiKeyEnvVar;
  if (config.apiKey !== undefined) doc.apiKey = config.apiKey;
  return doc;
}

function assertHttpUrl(value: string, field: string): void {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new AppError('VALIDATION_ERROR', `${field} must be an absolute http(s) URL`, { [field]: value });
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new AppError('VALIDATION_ERROR', `${field} must be an absolute http(s) URL`, { [field]: value });
  }
}

function stripUndefined(input: WebConfigureInput): Partial<WebConfig> {
  const patch: Partial<WebConfig> = {};
  if (input.enabled !== undefined) patch.enabled = input.enabled;
  if (input.provider !== undefined) patch.provider = input.provider;
  if (input.searxngUrl !== undefined) patch.searxngUrl = input.searxngUrl;
  if (input.apiKeyEnvVar !== undefined) patch.apiKeyEnvVar = input.apiKeyEnvVar;
  if (input.apiKey !== undefined) patch.apiKey = input.apiKey;
  if (input.maxResults !== undefined) patch.maxResults = input.maxResults;
  if (input.timeoutMs !== undefined) patch.timeoutMs = input.timeoutMs;
  if (input.maxFetchChars !== undefined) patch.maxFetchChars = input.maxFetchChars;
  return patch;
}

async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
  const dir = path.dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`);
  try {
    await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, filePath);
    await chmod(filePath, 0o600);
  } catch (error) {
    await rm(tmp, { force: true });
    if (error instanceof AppError) throw error;
    throw new AppError('INVALID_STATE', 'Unable to write web config', {
      path: filePath,
      cause: errorText(error),
    });
  }
}

export class WebConfigStore {
  readonly filePath: string;

  constructor(filePath?: string) {
    this.filePath = filePath === undefined || filePath.trim() === '' ? resolveWebConfigPath() : filePath;
  }

  async get(): Promise<WebConfig> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, 'utf8');
    } catch (error) {
      if (isEnoent(error)) return defaultWebConfig();
      throw new AppError('INVALID_STATE', 'Unable to read web config', {
        path: this.filePath,
        cause: errorText(error),
      });
    }
    return parseConfigDocument(raw, this.filePath);
  }

  async getPublic(): Promise<WebConfigPublic> {
    return toPublicConfig(await this.get());
  }

  async update(input: WebConfigureInput): Promise<WebConfigPublic> {
    const parsed = webConfigureInputSchema.safeParse(input);
    if (!parsed.success) throw validationError(parsed.error, this.filePath);
    const patch = stripUndefined(parsed.data);
    if (patch.searxngUrl !== undefined) assertHttpUrl(patch.searxngUrl, 'searxngUrl');
    const next = WebConfigSchema.parse({ ...(await this.get()), ...patch });
    await writeJsonAtomic(this.filePath, serializeConfig(next));
    return toPublicConfig(next);
  }
}

export function loadWebConfigSync(filePath = resolveWebConfigPath()): WebConfig {
  try {
    return parseConfigDocument(readFileSync(filePath, 'utf8'), filePath);
  } catch (error) {
    if (isEnoent(error)) return defaultWebConfig();
    throw error;
  }
}

export async function loadWebConfig(filePath = resolveWebConfigPath()): Promise<WebConfig> {
  return new WebConfigStore(filePath).get();
}

export function registerWebConfigTools(server: McpServer, store: WebConfigStore, logger?: Logger): void {
  server.registerTool(
    'web_configure',
    {
      title: 'Configure web search',
      description:
        'Update web search and fetch settings used by the Pi bridge. The API key is stored in the local web config and omitted from the result. SearXNG may point at a local instance.',
      inputSchema: webConfigureInputSchema,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async (args) => {
      try {
        return okResult(await store.update(args));
      } catch (error) {
        return errorResult(error, logger);
      }
    },
  );

  server.registerTool(
    'web_get_config',
    {
      title: 'Get web config',
      description:
        'Return the current web search and fetch settings. The API key is redacted. hasApiKey reports whether a key is available from the config file or its environment variable.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, openWorldHint: false, destructiveHint: false },
    },
    async () => {
      try {
        return okResult(await store.getPublic());
      } catch (error) {
        return errorResult(error, logger);
      }
    },
  );
}
