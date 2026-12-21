import { spawn, spawnSync } from 'node:child_process';
import { access, chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterEach, describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DIST_INDEX = path.join(REPO_ROOT, 'dist', 'index.js');
const FAKE_PI = fileURLToPath(new URL('../fixtures/fake-pi-rpc.mjs', import.meta.url));

const EXPECTED_TOOLS = [
  'agent_cancel_session',
  'agent_get_session',
  'agent_list_sessions',
  'agent_pi_ping',
  'agent_send_message',
  'agent_start_session',
  'agent_submit_advice',
  'agent_submit_user_reply',
  'pi_health_check',
  'pi_list_models',
  'pi_upsert_model',
  'web_configure',
  'web_get_config',
];

const tempDirs: string[] = [];
let serverPid: number | undefined;
let fakePid: number | undefined;

afterEach(async () => {
  if (fakePid !== undefined && alive(fakePid)) {
    try {
      process.kill(fakePid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
  if (serverPid !== undefined && alive(serverPid)) {
    try {
      process.kill(serverPid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
  fakePid = undefined;
  serverPid = undefined;
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('stdio e2e', () => {
  it(
    'drives the compiled server over stdio and reaps Pi when the client closes',
    async () => {
      await access(DIST_INDEX);
      const root = await tempDir();
      const workspace = path.join(root, 'workspace');
      const outside = path.join(root, 'outside');
      const stateDir = path.join(root, 'state');
      const agentDir = path.join(root, 'agent');
      await mkdir(workspace);
      await mkdir(outside);
      await mkdir(stateDir);
      await mkdir(agentDir);

      const wrapper = await writeFakePiWrapper(path.join(root, 'bin'));
      const stderrChunks: string[] = [];
      const protocolErrors: string[] = [];
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [DIST_INDEX],
        cwd: REPO_ROOT,
        stderr: 'pipe',
        env: {
          AGENT_PI_PI_BIN: wrapper,
          AGENT_PI_WORKSPACE_ROOT: workspace,
          AGENT_PI_STATE_DIR: stateDir,
          AGENT_PI_PI_AGENT_DIR: agentDir,
          AGENT_PI_SANDBOX: 'none',
          AGENT_PI_LOG_LEVEL: 'info',
        },
      });
      transport.stderr?.on('data', (chunk: Buffer | string) => {
        stderrChunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
      });

      const client = new Client({ name: 'agent-pi-stdio-e2e', version: '0.0.0' });
      client.onerror = (error) => {
        protocolErrors.push(error.message);
      };

      try {
        await client.connect(transport);
        serverPid = transport.pid ?? undefined;
        expect(serverPid).toEqual(expect.any(Number));

        const listed = await client.listTools();
        expect(listed.tools.map((tool) => tool.name).sort()).toEqual(EXPECTED_TOOLS);

        const health = payload(
          await callTool(client, 'pi_health_check', {}, stderrChunks),
        );
        expect(health).toMatchObject({
          ok: true,
          version: 'fake-pi 1.9.1',
          piBin: wrapper,
          modelsJsonExists: false,
        });

        const configured = payload(
          await callTool(client, 'web_configure', { provider: 'duckduckgo', maxResults: 3, enabled: true }, stderrChunks),
        );
        expect(configured).toMatchObject({
          provider: 'duckduckgo',
          maxResults: 3,
          enabled: true,
          hasApiKey: false,
        });

        const started = payload(
          await callTool(
            client,
            'agent_start_session',
            {
              task: 'Decide the public API style and implement it.',
              workspaceRoot: workspace,
              workspaceContext: 'The service lives in src/api.ts.',
            },
            stderrChunks,
          ),
        );
        expect(started).toMatchObject({
          status: 'awaiting_user_input',
          toolCallCount: 3,
          modifiedFiles: ['src/api.ts'],
          userPrompt: {
            requestId: 'ui-1',
            method: 'select',
            title: 'Use REST or GraphQL?',
            options: ['REST', 'GraphQL'],
          },
        });
        expect(started.summary).toBeUndefined();

        fakePid = Number((await readFile(path.join(workspace, 'fake-pi.pid'), 'utf8')).trim());
        expect(alive(fakePid)).toBe(true);

        const completed = payload(
          await callTool(
            client,
            'agent_submit_user_reply',
            { sessionId: started.sessionId, requestId: 'ui-1', reply: 'REST' },
            stderrChunks,
          ),
        );
        expect(completed).toMatchObject({
          sessionId: started.sessionId,
          status: 'completed',
          modifiedFiles: ['src/api.ts'],
          toolCallCount: 3,
          summary: 'Implemented the API with REST.',
          usage: { inputTokens: 12, outputTokens: 7, totalTokens: 19 },
        });
        expect(alive(fakePid)).toBe(true);

        const rejected = await callTool(
          client,
          'agent_start_session',
          { task: 'read secrets', workspaceRoot: outside },
          stderrChunks,
        );
        expect(rejected.isError).toBe(true);
        expect(failureCode(rejected)).toBe('VALIDATION_ERROR');
        await expect(readFile(path.join(outside, 'fake-pi.pid'))).rejects.toThrow();

        const stderrText = stderrChunks.join('');
        expect(protocolErrors, stderrText).toEqual([]);
        expect(stderrText).toContain('agent-pi listening');
        expect(stderrText).toContain('ignored malformed Pi stdout');
        expect(stderrText).not.toContain('"jsonrpc"');

        await client.close();
        expect(await waitDead(serverPid!)).toBe(true);
        expect(await waitDead(fakePid)).toBe(true);
        expect(childPids(serverPid!)).toEqual([]);
      } finally {
        await client.close().catch(() => undefined);
      }
    },
    30_000,
  );

  it(
    'shuts down and reaps Pi when stdin reaches EOF without a signal',
    async () => {
      await access(DIST_INDEX);
      const root = await tempDir();
      const workspace = path.join(root, 'workspace');
      const stateDir = path.join(root, 'state');
      const agentDir = path.join(root, 'agent');
      await mkdir(workspace);
      await mkdir(stateDir);
      await mkdir(agentDir);

      const wrapper = await writeFakePiWrapper(path.join(root, 'bin'));
      const child = spawn(process.execPath, [DIST_INDEX], {
        cwd: workspace,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          AGENT_PI_PI_BIN: wrapper,
          AGENT_PI_WORKSPACE_ROOT: '.',
          AGENT_PI_STATE_DIR: stateDir,
          AGENT_PI_PI_AGENT_DIR: agentDir,
          AGENT_PI_SANDBOX: 'none',
          AGENT_PI_LOG_LEVEL: 'info',
        },
      });
      serverPid = child.pid;
      expect(serverPid).toEqual(expect.any(Number));

      const responses = new Map<number, (msg: Record<string, unknown>) => void>();
      let stdoutBuf = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdoutBuf += chunk;
        let idx = stdoutBuf.indexOf('\n');
        while (idx !== -1) {
          const line = stdoutBuf.slice(0, idx).trim();
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (line.length > 0) {
            const parsed = JSON.parse(line) as Record<string, unknown>;
            if (typeof parsed.id === 'number') {
              const resolver = responses.get(parsed.id);
              if (resolver !== undefined) {
                responses.delete(parsed.id);
                resolver(parsed);
              }
            }
          }
          idx = stdoutBuf.indexOf('\n');
        }
      });

      const sendRequest = (id: number, method: string, params?: Record<string, unknown>): Promise<Record<string, unknown>> =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${method}`)), 10_000);
          responses.set(id, (msg) => {
            clearTimeout(timer);
            resolve(msg);
          });
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        });

      try {
        const init = await sendRequest(1, 'initialize', {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'eof-test', version: '0.0.0' },
        });
        expect((init.result as Record<string, unknown>)?.instructions).toEqual(expect.any(String));
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

        const started = await sendRequest(2, 'tools/call', {
          name: 'agent_start_session',
          arguments: { task: 'Decide the public API style and implement it.' },
        });
        const result = started.result as { isError?: boolean; structuredContent?: Record<string, unknown> };
        expect(result.isError).not.toBe(true);
        expect(result.structuredContent?.status).toBe('awaiting_user_input');

        fakePid = Number((await readFile(path.join(workspace, 'fake-pi.pid'), 'utf8')).trim());
        expect(alive(fakePid)).toBe(true);

        // Close stdin without sending SIGTERM or SIGINT.
        child.stdin.end();
        expect(await waitDead(serverPid!)).toBe(true);
        expect(await waitDead(fakePid)).toBe(true);
      } finally {
        if (!child.stdin.destroyed) child.stdin.end();
      }
    },
    30_000,
  );
});

async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown>,
  stderrChunks: string[],
): Promise<{ isError?: boolean; structuredContent?: unknown }> {
  try {
    return await client.callTool({ name, arguments: args });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const stderr = stderrChunks.join('').trim();
    throw new Error(`${name} failed: ${message}${stderr.length > 0 ? `\nstderr:\n${stderr}` : ''}`, { cause: error });
  }
}

function payload(result: { isError?: boolean; structuredContent?: unknown }): Record<string, unknown> {
  expect(result.isError).not.toBe(true);
  if (result.structuredContent === null || typeof result.structuredContent !== 'object') {
    throw new Error(`missing structuredContent: ${JSON.stringify(result)}`);
  }
  return result.structuredContent as Record<string, unknown>;
}

function failureCode(result: { structuredContent?: unknown }): string {
  const body = result.structuredContent;
  if (body === null || typeof body !== 'object' || !('error' in body)) return '';
  const error = body.error;
  if (error === null || typeof error !== 'object' || !('code' in error)) return '';
  return typeof error.code === 'string' ? error.code : '';
}

async function writeFakePiWrapper(binDir: string): Promise<string> {
  await mkdir(binDir);
  const wrapper = path.join(binDir, 'fake-pi');
  const script = [
    '#!/bin/sh',
    'if [ "${1:-}" = "--version" ]; then',
    "  printf '%s\\n' 'fake-pi 1.9.1'",
    '  exit 0',
    'fi',
    `exec ${shellQuote(process.execPath)} ${shellQuote(FAKE_PI)} "$@"`,
    '',
  ].join('\n');
  await writeFile(wrapper, script, { mode: 0o755 });
  await chmod(wrapper, 0o755);
  return wrapper;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agent-pi-stdio-'));
  tempDirs.push(dir);
  return dir;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
    return code !== 'ESRCH';
  }
}

async function waitDead(pid: number): Promise<boolean> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (!alive(pid)) return true;
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
  }
  return !alive(pid);
}

function childPids(pid: number): number[] {
  const listed = spawnSync('ps', ['-o', 'pid=', '--ppid', String(pid)], { encoding: 'utf8' });
  if (listed.status !== 0 || listed.stdout.trim().length === 0) return [];
  return listed.stdout
    .split('\n')
    .map((line) => Number(line.trim()))
    .filter((value) => Number.isInteger(value) && value > 0);
}
