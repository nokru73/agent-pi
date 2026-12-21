import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client, InMemoryTransport } from '@modelcontextprotocol/client';
import type { McpServer } from '@modelcontextprotocol/server';
import { afterEach, describe, expect, it } from 'vitest';
import { createLogger, sdkStderrLogger } from '../../src/mcp/logger.js';
import { AppError, errorResult, okResult } from '../../src/mcp/responses.js';
import { createMcpServer, SERVER_INSTRUCTIONS } from '../../src/mcp/server.js';
import { checkPiHealth, PiModelsStore, resolvePiAgentDir, resolvePiBin } from '../../src/pi-config/models.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agent-pi-'));
  tempDirs.push(dir);
  return dir;
}

function spyWrite(stream: NodeJS.WriteStream): { chunks: string[]; restore: () => void } {
  const chunks: string[] = [];
  const original = stream.write;
  stream.write = ((chunk: unknown, encoding?: unknown, cb?: unknown) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8'));
    if (typeof encoding === 'function') {
      return original.call(stream, chunk as never, encoding as never);
    }
    return original.call(stream, chunk as never, encoding as never, cb as never);
  }) as typeof stream.write;
  return {
    chunks,
    restore() {
      stream.write = original;
    },
  };
}

async function withClient(server: McpServer, run: (client: Client) => Promise<void>): Promise<void> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'agent-pi-test', version: '0.0.0' });
  const stdout = spyWrite(process.stdout);
  try {
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    await run(client);
    const leaked = stdout.chunks.filter((chunk) => chunk.includes('jsonrpc') || chunk.includes('"msg"'));
    expect(leaked).toEqual([]);
  } finally {
    stdout.restore();
    await client.close();
    await server.close();
  }
}

describe('createLogger', () => {
  it('writes one-line JSON to the given stream and never to stdout', () => {
    const lines: string[] = [];
    const stream = {
      write(chunk: string) {
        lines.push(chunk);
        return true;
      },
    } as NodeJS.WritableStream;
    const stdout = spyWrite(process.stdout);

    try {
      const logger = createLogger({ level: 'debug', stream });
      logger.info('hello', { a: 1 });
      logger.debug('dbg');
      expect(() => createLogger({ stream: process.stdout })).toThrow(/stdout/);
    } finally {
      stdout.restore();
    }

    expect(stdout.chunks.filter((chunk) => chunk.includes('hello') || chunk.includes('dbg'))).toEqual([]);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/\n$/);
    expect(lines[0]?.trim().split('\n')).toHaveLength(1);
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({ level: 'info', msg: 'hello', meta: { a: 1 } });
    expect(typeof JSON.parse(lines[0] ?? '').ts).toBe('string');
    expect(JSON.parse(lines[1] ?? '')).toMatchObject({ level: 'debug', msg: 'dbg' });
    expect(JSON.parse(lines[1] ?? '').meta).toBeUndefined();
  });

  it('drops messages below the configured level and defaults to stderr', () => {
    const token = `agent-pi-log-${Date.now()}-stderr`;
    const stdout = spyWrite(process.stdout);
    const stderr = spyWrite(process.stderr);
    const captured: string[] = [];
    try {
      const filtered = createLogger({
        level: 'warn',
        stream: {
          write(chunk: string) {
            captured.push(String(chunk));
            return true;
          },
        } as NodeJS.WritableStream,
      });
      filtered.info('hidden');
      filtered.warn('visible');
      expect(captured).toHaveLength(1);
      expect(JSON.parse(captured[0] ?? '').msg).toBe('visible');

      createLogger().error(token);
    } finally {
      stdout.restore();
      stderr.restore();
    }

    expect(stderr.chunks.some((chunk) => chunk.includes(token))).toBe(true);
    expect(stdout.chunks.some((chunk) => chunk.includes(token))).toBe(false);
  });

  it('routes SDK diagnostics through the stderr logger', () => {
    const lines: string[] = [];
    const logger = createLogger({
      level: 'debug',
      stream: {
        write(chunk: string) {
          lines.push(String(chunk));
          return true;
        },
      } as NodeJS.WritableStream,
    });
    const sdk = sdkStderrLogger(logger);
    sdk.warn?.('sdk warning', { component: 'mcp' });
    sdk.debug?.('sdk debug');
    expect(JSON.parse(lines[0] ?? '')).toMatchObject({
      level: 'warn',
      msg: 'sdk warning',
      meta: { component: 'mcp' },
    });
    expect(JSON.parse(lines[1] ?? '')).toMatchObject({ level: 'debug', msg: 'sdk debug' });
  });
});

describe('tool results', () => {
  it('returns pretty JSON text and structured content', () => {
    expect(okResult({ ok: true })).toEqual({
      content: [{ type: 'text', text: JSON.stringify({ ok: true }, null, 2) }],
      structuredContent: { ok: true },
    });
  });

  it('returns an error result and logs the stack only to stderr', () => {
    const token = `missing-model-${Date.now()}`;
    const stdout = spyWrite(process.stdout);
    const stderr = spyWrite(process.stderr);
    let result: ReturnType<typeof errorResult>;
    try {
      result = errorResult(new AppError('NOT_FOUND', token, { id: 'nope' }));
    } finally {
      stdout.restore();
      stderr.restore();
    }

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      error: { code: 'NOT_FOUND', message: token, details: { id: 'nope' } },
    });
    expect(result.content[0]?.text).not.toContain('stack');
    expect(stdout.chunks.some((chunk) => chunk.includes(token))).toBe(false);

    const logged = stderr.chunks.map((chunk) => chunk.trim()).filter((chunk) => chunk.includes(token));
    expect(logged.length).toBeGreaterThan(0);
    const entry = JSON.parse(logged[0] ?? '') as { meta?: { stack?: string } };
    expect(entry.meta?.stack).toContain('AppError');
    expect(logged[0]?.includes('\n')).toBe(false);
  });

  it('maps unexpected errors to INTERNAL_ERROR', () => {
    const stderr = spyWrite(process.stderr);
    try {
      const result = errorResult(new Error('boom'));
      expect(result.structuredContent.error).toEqual({ code: 'INTERNAL_ERROR', message: 'boom' });
      expect(result.content[0]?.text).not.toContain('at ');
    } finally {
      stderr.restore();
    }
  });
});

describe('agent_pi_ping', () => {
  it('answers over an in-memory transport and advertises server instructions', async () => {
    const server = createMcpServer();
    await withClient(server, async (client) => {
      expect(client.getInstructions()).toBe(SERVER_INSTRUCTIONS);
      const result = await client.callTool({ name: 'agent_pi_ping', arguments: {} });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toEqual({ ok: true, name: 'agent-pi', version: '0.1.0' });
      expect(result.content).toEqual([
        { type: 'text', text: JSON.stringify({ ok: true, name: 'agent-pi', version: '0.1.0' }, null, 2) },
      ]);
    });
  });
});

describe('pi binary resolution', () => {
  it('prefers AGENT_PI_PI_BIN and AGENT_PI_PI_AGENT_DIR', async () => {
    const previousBin = process.env.AGENT_PI_PI_BIN;
    const previousDir = process.env.AGENT_PI_PI_AGENT_DIR;
    process.env.AGENT_PI_PI_BIN = '/tmp/custom-pi';
    process.env.AGENT_PI_PI_AGENT_DIR = '/tmp/custom-agent';
    try {
      await expect(resolvePiBin()).resolves.toBe('/tmp/custom-pi');
      expect(resolvePiAgentDir()).toBe('/tmp/custom-agent');
    } finally {
      restoreEnv('AGENT_PI_PI_BIN', previousBin);
      restoreEnv('AGENT_PI_PI_AGENT_DIR', previousDir);
    }
  });

  it('falls back to ~/.local/bin/pi when PATH has no pi', async () => {
    const previousBin = process.env.AGENT_PI_PI_BIN;
    const previousPath = process.env.PATH;
    delete process.env.AGENT_PI_PI_BIN;
    process.env.PATH = path.join(os.tmpdir(), 'agent-pi-empty-path');
    try {
      await expect(resolvePiBin()).resolves.toBe(path.join(os.homedir(), '.local', 'bin', 'pi'));
    } finally {
      restoreEnv('AGENT_PI_PI_BIN', previousBin);
      restoreEnv('PATH', previousPath);
    }
  });
});

describe('PiModelsStore', () => {
  it('preserves existing providers and unknown fields when upserting', async () => {
    const agentDir = await tempDir();
    const existing = {
      $schema: 'https://pi.dev/schemas/models.schema.json',
      providers: {
        strata: {
          baseUrl: 'http://127.0.0.1:47831/v1',
          api: 'openai-completions',
          apiKey: 'strata-secret-key',
          compat: {
            supportsDeveloperRole: false,
            supportsReasoningEffort: true,
            thinkingFormat: 'openai',
          },
          models: [
            {
              id: 'strata',
              reasoning: true,
              contextWindow: 262144,
              maxTokens: 32768,
              thinkingLevelMap: { off: 'none', high: 'xhigh' },
              samplingParams: { temperature: 0.95, top_k: 20 },
            },
          ],
        },
      },
    };
    await writeFile(path.join(agentDir, 'models.json'), `${JSON.stringify(existing, null, 2)}\n`, { mode: 0o600 });

    const store = new PiModelsStore(agentDir);
    await store.upsertModel({
      providerId: 'qwen',
      modelId: 'qwen',
      name: 'Qwen',
      url: 'http://127.0.0.1',
      port: 8080,
      apiPath: '/v1',
      protocol: 'openai',
      supportsVision: true,
      reasoning: true,
      contextWindow: 32768,
      maxTokens: 8192,
      apiKey: 'super-secret-api-key',
      headers: { 'X-Test': '1' },
    });
    await store.upsertModel({
      providerId: 'claude-local',
      modelId: 'claude',
      url: 'http://127.0.0.1',
      port: 8080,
      protocol: 'anthropic',
      supportsVision: false,
    });
    await store.upsertModel({
      providerId: 'strata',
      modelId: 'strata-vision',
      name: 'Strata Vision',
      url: 'http://127.0.0.1:47831/v1',
      protocol: 'openai',
      supportsVision: true,
    });

    const saved = JSON.parse(await readFile(path.join(agentDir, 'models.json'), 'utf8')) as typeof existing & {
      providers: Record<string, Record<string, unknown>>;
    };
    expect(saved.$schema).toBe(existing.$schema);
    expect(saved.providers.strata).toMatchObject({
      baseUrl: 'http://127.0.0.1:47831/v1',
      api: 'openai-completions',
      apiKey: 'strata-secret-key',
      compat: existing.providers.strata.compat,
    });
    expect(saved.providers.strata.models?.[0]).toEqual(existing.providers.strata.models[0]);
    expect(saved.providers.strata.models?.[1]).toMatchObject({
      id: 'strata-vision',
      name: 'Strata Vision',
      input: ['text', 'image'],
    });
    expect(saved.providers.qwen).toMatchObject({
      baseUrl: 'http://127.0.0.1:8080/v1',
      api: 'openai-completions',
      apiKey: 'super-secret-api-key',
      headers: { 'X-Test': '1' },
      models: [
        {
          id: 'qwen',
          name: 'Qwen',
          input: ['text', 'image'],
          reasoning: true,
          contextWindow: 32768,
          maxTokens: 8192,
        },
      ],
    });
    expect(saved.providers['claude-local']).toMatchObject({
      baseUrl: 'http://127.0.0.1:8080',
      api: 'anthropic-messages',
      models: [{ id: 'claude', input: ['text'] }],
    });
    expect((await stat(path.join(agentDir, 'models.json'))).mode & 0o777).toBe(0o600);

    const listed = JSON.stringify(await store.listModels());
    expect(listed).not.toContain('super-secret-api-key');
    expect(listed).not.toContain('strata-secret-key');
    expect(JSON.parse(listed)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ providerId: 'qwen', hasApiKey: true, api: 'openai-completions' }),
        expect.objectContaining({ providerId: 'strata', hasApiKey: true }),
      ]),
    );
  });

  it('updates a model without dropping sampling params or the provider api key', async () => {
    const agentDir = await tempDir();
    const store = new PiModelsStore(agentDir);
    await store.upsertModel({
      providerId: 'local',
      modelId: 'base',
      url: 'http://127.0.0.1:9000/v1',
      protocol: 'openai',
      apiKey: 'keep-me',
    });
    const filePath = path.join(agentDir, 'models.json');
    const doc = JSON.parse(await readFile(filePath, 'utf8')) as {
      providers: { local: { models: Array<Record<string, unknown>> } };
    };
    const model = doc.providers.local.models[0];
    if (model === undefined) throw new Error('expected model');
    model.samplingParams = { temperature: 0.2 };
    model.thinkingLevelMap = { low: 'low' };
    await writeFile(filePath, `${JSON.stringify(doc, null, 2)}\n`, { mode: 0o600 });

    await store.upsertModel({
      providerId: 'local',
      modelId: 'base',
      name: 'Base',
      url: 'http://127.0.0.1:9001/v1',
      protocol: 'openai',
    });

    const updated = JSON.parse(await readFile(filePath, 'utf8')) as {
      providers: { local: { apiKey?: string; baseUrl?: string; models: Array<Record<string, unknown>> } };
    };
    expect(updated.providers.local.apiKey).toBe('keep-me');
    expect(updated.providers.local.baseUrl).toBe('http://127.0.0.1:9001/v1');
    expect(updated.providers.local.models[0]).toMatchObject({
      id: 'base',
      name: 'Base',
      samplingParams: { temperature: 0.2 },
      thinkingLevelMap: { low: 'low' },
      input: ['text'],
    });
    expect(JSON.stringify(await store.listModels())).not.toContain('keep-me');
  });
});

describe('pi tools', () => {
  it('redacts apiKey from pi_list_models and pi_upsert_model', async () => {
    const agentDir = await tempDir();
    const server = createMcpServer({ agentDir });
    await withClient(server, async (client) => {
      const saved = await client.callTool({
        name: 'pi_upsert_model',
        arguments: {
          providerId: 'qwen',
          modelId: 'qwen',
          url: 'http://127.0.0.1',
          port: 8080,
          apiPath: 'v1',
          protocol: 'openai',
          supportsVision: true,
          apiKey: 'super-secret-api-key',
        },
      });
      const listed = await client.callTool({ name: 'pi_list_models', arguments: {} });
      const upsertText = JSON.stringify(saved);
      const listText = JSON.stringify(listed);
      expect(saved.isError).not.toBe(true);
      expect(listed.isError).not.toBe(true);
      expect(upsertText).not.toContain('super-secret-api-key');
      expect(listText).not.toContain('super-secret-api-key');
      expect(listed.structuredContent).toMatchObject({
        providers: [
          {
            providerId: 'qwen',
            baseUrl: 'http://127.0.0.1:8080/v1',
            api: 'openai-completions',
            hasApiKey: true,
            models: [{ id: 'qwen', supportsVision: true, reasoning: false }],
          },
        ],
      });
      const file = await readFile(path.join(agentDir, 'models.json'), 'utf8');
      expect(file).toContain('super-secret-api-key');
    });
  });

  it('reports pi_health_check for a fake executable', async () => {
    const dir = await tempDir();
    const bin = path.join(dir, 'pi');
    const agentDir = path.join(dir, 'agent');
    await writeFile(bin, '#!/bin/sh\necho 1.9.1\n', { mode: 0o755 });
    await chmod(bin, 0o755);
    await mkdir(agentDir, { recursive: true });
    await writeFile(
      path.join(agentDir, 'models.json'),
      JSON.stringify({
        providers: { strata: { models: [{ id: 'a' }, { id: 'b' }] } },
      }),
    );

    const health = await checkPiHealth({ piBin: bin, agentDir });
    expect(health).toMatchObject({
      ok: true,
      piBin: bin,
      version: '1.9.1',
      agentDir,
      modelsJsonExists: true,
      providerCount: 1,
      modelCount: 2,
    });

    const server = createMcpServer();
    await withClient(server, async (client) => {
      const result = await client.callTool({
        name: 'pi_health_check',
        arguments: { piBin: bin, agentDir },
      });
      expect(result.isError).not.toBe(true);
      expect(result.structuredContent).toMatchObject({ ok: true, version: '1.9.1', modelCount: 2 });
    });

    await chmod(bin, 0o644);
    const blocked = await checkPiHealth({ piBin: bin, agentDir });
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toContain('not executable');
  });
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}
