import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/client';
import type { McpServer } from '@modelcontextprotocol/server';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createLogger } from '../../src/mcp/logger.js';
import { createMcpServer } from '../../src/mcp/server.js';
import {
  ADVICE_UI_PLACEHOLDER,
  agentEndWillRetry,
  assistantTextFromEvent,
  classifyUiRequest,
  createJsonlParser,
  encodeAdvicePrompt,
  usageFromEvent,
} from '../../src/rpc/protocol.js';
import { buildPiSpawnPlan } from '../../src/rpc/process.js';
import { MAX_ADVICE_DIFF_CHARS, PiSessionManager, captureWorkspaceDiff } from '../../src/rpc/session-manager.js';
import { extensionReply } from '../../src/tools/agent-tools.js';
import { WebConfigStore } from '../../src/web/config.js';

const FAKE_PI = fileURLToPath(new URL('../fixtures/fake-pi-rpc.mjs', import.meta.url));

const ENV_KEYS = [
  'AGENT_PI_WORKSPACE_ROOT',
  'AGENT_PI_PI_BIN',
  'AGENT_PI_PI_AGENT_DIR',
  'AGENT_PI_SANDBOX',
  'AGENT_PI_SHELL_MODE',
  'PI_CODING_AGENT_DIR',
] as const;

const tempDirs: string[] = [];
const managers: PiSessionManager[] = [];
const baselineEnv = snapshotEnv();

beforeAll(async () => {
  await chmod(FAKE_PI, 0o755);
});

afterEach(async () => {
  restoreEnv(baselineEnv);
  await Promise.all(managers.splice(0).map((manager) => manager.closeAll().catch(() => undefined)));
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('pi rpc protocol', () => {
  it('parses partial JSONL and classifies dialog versus passive UI', () => {
    const values: unknown[] = [];
    const invalid: string[] = [];
    const parser = createJsonlParser(
      (value) => values.push(value),
      (line) => invalid.push(line),
    );
    parser.push('{"type":"agent_start"');
    expect(values).toEqual([]);
    parser.push(
      '}\n\nnot-json\n{"type":"extension_ui_request","id":"ui-1","method":"select","title":"Use REST or GraphQL?","options":["REST","GraphQL"]}\n',
    );
    expect(invalid).toEqual(['not-json']);
    expect(values).toHaveLength(2);
    expect(classifyUiRequest(values[1])).toEqual({
      kind: 'blocking',
      request: {
        type: 'extension_ui_request',
        id: 'ui-1',
        method: 'select',
        title: 'Use REST or GraphQL?',
        options: ['REST', 'GraphQL'],
      },
    });
    const adviceTitle = encodeAdvicePrompt({
      trigger: 'model_request',
      question: 'How should overflow be handled?',
      error: 'TypeError: overflow',
      relevantFiles: ['src/math.ts'],
    });
    expect(
      classifyUiRequest({
        type: 'extension_ui_request',
        id: 'advice-1',
        method: 'input',
        title: adviceTitle,
        placeholder: ADVICE_UI_PLACEHOLDER,
      }),
    ).toEqual({
      kind: 'advice',
      request: {
        id: 'advice-1',
        trigger: 'model_request',
        question: 'How should overflow be handled?',
        error: 'TypeError: overflow',
        relevantFiles: ['src/math.ts'],
      },
    });
    expect(
      classifyUiRequest({
        type: 'extension_ui_request',
        id: 'advice-bad',
        method: 'input',
        title: 'not-json',
        placeholder: ADVICE_UI_PLACEHOLDER,
      }),
    ).toEqual({
      kind: 'advice',
      request: {
        id: 'advice-bad',
        trigger: 'model_request',
        question: 'not-json',
      },
    });
    expect(
      classifyUiRequest({
        type: 'extension_ui_request',
        id: 'ui-input',
        method: 'input',
        title: adviceTitle,
        placeholder: 'name',
      }),
    ).toMatchObject({ kind: 'blocking', request: { id: 'ui-input', method: 'input' } });
    expect(classifyUiRequest({ type: 'extension_ui_request', method: 'notify', message: 'thinking' })).toEqual({
      kind: 'passive',
      method: 'notify',
    });
    expect(classifyUiRequest({ type: 'extension_ui_request', method: 'setStatus' })).toEqual({
      kind: 'passive',
      method: 'setStatus',
    });
    expect(
      assistantTextFromEvent({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'Implemented the API with REST.' }],
          usage: { input: 12, output: 7, totalTokens: 19 },
        },
      }),
    ).toBe('Implemented the API with REST.');
    expect(
      usageFromEvent({
        message: { role: 'assistant', usage: { input: 12, output: 7, totalTokens: 19 } },
      }),
    ).toEqual({ inputTokens: 12, outputTokens: 7, totalTokens: 19 });
    expect(agentEndWillRetry({ type: 'agent_end', willRetry: true })).toBe(true);
    expect(agentEndWillRetry({ type: 'agent_end', willRetry: false })).toBe(false);
  });

  it('maps replies onto extension_ui_response fields', () => {
    expect(extensionReply('select', { requestId: 'ui-1', reply: 'REST' })).toEqual({
      requestId: 'ui-1',
      value: 'REST',
    });
    expect(extensionReply('confirm', { requestId: 'ui-confirm', reply: 'yes' })).toEqual({
      requestId: 'ui-confirm',
      confirmed: true,
    });
    expect(extensionReply('confirm', { requestId: 'ui-confirm', reply: 'true' })).toEqual({
      requestId: 'ui-confirm',
      confirmed: true,
    });
    expect(extensionReply('confirm', { requestId: 'ui-confirm', confirmed: false })).toEqual({
      requestId: 'ui-confirm',
      confirmed: false,
    });
    expect(extensionReply('editor', { requestId: 'ui-editor', cancelled: true, reply: 'ignored' })).toEqual({
      requestId: 'ui-editor',
      cancelled: true,
    });
    expect(() => extensionReply('input', { requestId: 'ui-input' })).toThrow(/reply is required/);
  });

  it('builds an unsandboxed argv and a bwrap argv', () => {
    const plain = buildPiSpawnPlan({
      piBin: '/usr/bin/pi',
      extensionPath: '/opt/agent-pi-bridge.js',
      workspaceRootReal: '/work',
      agentDirReal: '/agent',
      shellMode: 'workspace',
      provider: 'qwen',
      modelId: 'qwen',
      enableWeb: true,
      webConfigPath: '/state/web.json',
      modifiedFilesLog: '/tmp/agent-pi-sess.log',
      forwardAgentDir: false,
      sandboxedWith: 'none',
      baseEnv: { PATH: '/usr/bin', PI_CODING_AGENT_DIR: 'keep-me' },
    });
    expect(plain.command).toBe('/usr/bin/pi');
    expect(plain.cwd).toBe('/work');
    expect(plain.sandboxedWith).toBe('none');
    expect(plain.env.AGENT_PI_SESSION_WORKSPACE).toBe('/work');
    expect(plain.env.AGENT_PI_SESSION_SHELL_MODE).toBe('workspace');
    expect(plain.env.AGENT_PI_SESSION_ENABLE_WEB).toBe('true');
    expect(plain.env.PI_CODING_AGENT_DIR).toBe('keep-me');
    expect(plain.args).toEqual([
      '--mode',
      'rpc',
      '--no-session',
      '-e',
      '/opt/agent-pi-bridge.js',
      '--provider',
      'qwen',
      '--model',
      'qwen',
      '--tools',
      'read,edit,write,grep,find,ls,bash,ask_user,request_advice,web_search,web_fetch',
    ]);
    expect(plain.env.AGENT_PI_MAX_ADVICE_CALLS).toBe('3');
    expect(plain.env.AGENT_PI_STUCK_REPEAT_THRESHOLD).toBe('3');
    expect(plain.env.AGENT_PI_STUCK_ERROR_THRESHOLD).toBe('4');

    const sandboxed = buildPiSpawnPlan({
      piBin: '/usr/bin/pi',
      extensionPath: '/opt/agent-pi-bridge.js',
      workspaceRootReal: '/work',
      agentDirReal: '/agent',
      shellMode: 'disabled',
      enableWeb: false,
      webConfigPath: '/state/web.json',
      modifiedFilesLog: '/agent/agent-pi-sessions/sess.log',
      forwardAgentDir: true,
      sandboxedWith: 'bwrap',
      bwrapBin: '/usr/bin/bwrap',
      baseEnv: { PATH: '/usr/bin', AGENT_PI_STUCK_REPEAT_THRESHOLD: '5' },
      maxAdviceCalls: 1,
    });
    expect(sandboxed.env.AGENT_PI_MAX_ADVICE_CALLS).toBe('1');
    expect(sandboxed.env.AGENT_PI_STUCK_REPEAT_THRESHOLD).toBe('5');
    expect(sandboxed.env.AGENT_PI_STUCK_ERROR_THRESHOLD).toBe('4');
    expect(sandboxed.command).toBe('/usr/bin/bwrap');
    expect(sandboxed.sandboxedWith).toBe('bwrap');
    expect(sandboxed.env.AGENT_PI_SESSION_ENABLE_WEB).toBe('false');
    expect(sandboxed.env.AGENT_PI_SESSION_SHELL_MODE).toBe('disabled');
    expect(sandboxed.env.PI_CODING_AGENT_DIR).toBe('/agent');
    expect(sandboxed.env.AGENT_PI_MODIFIED_FILES_LOG).toBe('/agent/agent-pi-sessions/sess.log');
    expect(sandboxed.args.slice(0, 3)).toEqual(['--ro-bind', '/', '/']);
    expect(sandboxed.args).toContain('/work');
    expect(sandboxed.args).toContain('/agent');
    const separator = sandboxed.args.indexOf('--');
    expect(sandboxed.args.slice(separator + 1)).toEqual([
      '/usr/bin/pi',
      '--mode',
      'rpc',
      '--no-session',
      '-e',
      '/opt/agent-pi-bridge.js',
      '--tools',
      'read,edit,write,grep,find,ls,ask_user,request_advice',
    ]);
  });
});

describe('pi rpc sessions', () => {
  it('pauses on select, resumes with the reply, then accepts a follow-up', async () => {
    await withSession(async (ctx) => {
      const listed = await ctx.client.listTools();
      const names = listed.tools.map((tool) => tool.name);
      expect(names).toEqual(
        expect.arrayContaining([
          'agent_start_session',
          'agent_submit_user_reply',
          'agent_submit_advice',
          'agent_send_message',
          'agent_get_session',
          'agent_list_sessions',
          'agent_cancel_session',
        ]),
      );
      const startTool = listed.tools.find((tool) => tool.name === 'agent_start_session');
      expect(startTool?.outputSchema).toBeTruthy();

      const started = payload(
        await ctx.client.callTool({
          name: 'agent_start_session',
          arguments: {
            task: 'Decide the public API style and implement it.',
            workspaceRoot: ctx.workspace,
            workspaceContext: 'The service lives in src/api.ts.',
          },
        }),
      );
      expect(started).toMatchObject({
        status: 'awaiting_user_input',
        workspaceRoot: ctx.workspaceReal,
        sandboxedWith: 'none',
        toolCallCount: 3,
        model: { provider: 'qwen', modelId: 'qwen' },
        modifiedFiles: ['src/api.ts'],
        userPrompt: {
          requestId: 'ui-1',
          method: 'select',
          title: 'Use REST or GraphQL?',
          options: ['REST', 'GraphQL'],
        },
      });
      expect(started.summary).toBeUndefined();
      expect(String(started.nextAction)).toContain('agent_submit_user_reply');
      expect(ctx.logs.some((line) => line.includes('extension ui notify'))).toBe(true);
      expect(ctx.logs.some((line) => line.includes('extension ui setStatus'))).toBe(true);
      expect(ctx.logs.some((line) => line.includes('malformed'))).toBe(true);

      const sessionId = String(started.sessionId);
      const viewed = payload(
        await ctx.client.callTool({ name: 'agent_get_session', arguments: { sessionId } }),
      );
      expect(viewed.userPrompt).toMatchObject({ requestId: 'ui-1', method: 'select' });

      const waiting = payload(
        await ctx.client.callTool({
          name: 'agent_list_sessions',
          arguments: { status: 'awaiting_user_input' },
        }),
      );
      expect(waiting.sessions).toHaveLength(1);

      const tooSoon = await ctx.client.callTool({
        name: 'agent_send_message',
        arguments: { sessionId, message: 'too soon' },
      });
      expect(failure(tooSoon).code).toBe('INVALID_STATE');
      const adviceTooSoon = await ctx.client.callTool({
        name: 'agent_submit_advice',
        arguments: { sessionId, requestId: 'ui-1', advice: 'not yet' },
      });
      expect(failure(adviceTooSoon).code).toBe('INVALID_STATE');

      const wrong = await ctx.client.callTool({
        name: 'agent_submit_user_reply',
        arguments: { sessionId, requestId: 'nope', reply: 'REST' },
      });
      expect(failure(wrong).code).toBe('VALIDATION_ERROR');
      const before = await transcript(ctx.workspace);
      expect(before.some((line) => line.type === 'extension_ui_response')).toBe(false);

      const completed = payload(
        await ctx.client.callTool({
          name: 'agent_submit_user_reply',
          arguments: { sessionId, requestId: 'ui-1', reply: 'REST' },
        }),
      );
      expect(completed).toMatchObject({
        sessionId,
        status: 'completed',
        modifiedFiles: ['src/api.ts'],
        toolCallCount: 3,
        summary: 'Implemented the API with REST.',
        usage: { inputTokens: 12, outputTokens: 7, totalTokens: 19 },
      });
      expect(completed.userPrompt).toBeUndefined();
      expect(String(completed.nextAction)).toContain('agent_send_message');

      const lines = await transcript(ctx.workspace);
      expect(lines).toContainEqual({ type: 'extension_ui_response', id: 'ui-1', value: 'REST' });
      const prompts = lines.filter((line) => line.type === 'prompt');
      expect(prompts).toHaveLength(1);
      expect(String(prompts[0]?.message)).toContain('Decide the public API style');
      expect(String(prompts[0]?.message)).toContain('src/api.ts');
      expect(String(prompts[0]?.message)).toContain('ask_user');
      expect(String(prompts[0]?.message)).toContain('request_advice');
      expect(prompts[0]?.images).toBeUndefined();

      const follow = payload(
        await ctx.client.callTool({
          name: 'agent_send_message',
          arguments: {
            sessionId,
            message: 'Please apply the review note.',
            attachments: [{ mimeType: 'image/png', data: 'bbbb' }],
          },
        }),
      );
      expect(follow).toMatchObject({
        status: 'completed',
        summary: 'Follow-up applied.',
        toolCallCount: 3,
      });
      const after = await transcript(ctx.workspace);
      const followPrompt = after.filter((line) => line.type === 'prompt').at(-1);
      expect(followPrompt?.message).toBe('Please apply the review note.');
      expect(followPrompt?.images).toEqual([{ type: 'image', data: 'bbbb', mimeType: 'image/png' }]);
    });
  });

  it('forwards images, shell mode, web flag, and an explicit model', async () => {
    await withSession(async (ctx) => {
      process.env.AGENT_PI_PI_AGENT_DIR = ctx.agentDir;
      const image = payload(
        await ctx.client.callTool({
          name: 'agent_start_session',
          arguments: {
            task: 'IMAGE_ATTACH describe the screenshot',
            workspaceRoot: ctx.workspace,
            shellMode: 'disabled',
            enableWeb: false,
            provider: 'openai',
            modelId: 'local-qwen',
            attachments: [{ mimeType: 'image/png', data: 'aaaa' }],
          },
        }),
      );
      expect(image).toMatchObject({
        status: 'completed',
        summary: 'Saw the image.',
        model: { provider: 'openai', modelId: 'local-qwen' },
        sandboxedWith: 'none',
      });
      const env = await envDump(ctx.workspace);
      expect(env.cwd).toBe(ctx.workspaceReal);
      expect(env.AGENT_PI_SESSION_WORKSPACE).toBe(ctx.workspaceReal);
      expect(env.AGENT_PI_SESSION_SHELL_MODE).toBe('disabled');
      expect(env.AGENT_PI_SESSION_ENABLE_WEB).toBe('false');
      expect(env.AGENT_PI_WEB_CONFIG_PATH).toBe(ctx.webConfigPath);
      expect(env.PI_CODING_AGENT_DIR).toBe(ctx.agentDirReal);
      expect(env.argv).toContain('--mode');
      expect(env.argv).toContain('rpc');
      expect(env.argv).toContain('--no-session');
      const extension = env.argv[env.argv.indexOf('-e') + 1];
      expect(extension).toMatch(/agent-pi-bridge\.js$/);
      expect(env.argv[env.argv.indexOf('--tools') + 1]).toBe('read,edit,write,grep,find,ls,ask_user,request_advice');
      expect(env.AGENT_PI_MAX_ADVICE_CALLS).toBe('3');
      expect(env.AGENT_PI_STUCK_REPEAT_THRESHOLD).toBe('3');
      expect(env.AGENT_PI_STUCK_ERROR_THRESHOLD).toBe('4');
      expect(env.argv).toContain('--provider');
      expect(env.argv).toContain('openai');
      expect(env.argv).toContain('--model');
      expect(env.argv).toContain('local-qwen');
      const lines = await transcript(ctx.workspace);
      expect(lines).toContainEqual(
        expect.objectContaining({ type: 'set_model', provider: 'openai', modelId: 'local-qwen' }),
      );
      const prompt = lines.find((line) => line.type === 'prompt');
      expect(prompt?.images).toEqual([{ type: 'image', data: 'aaaa', mimeType: 'image/png' }]);
    });
  });

  it('resumes confirm, input, and editor dialogs', async () => {
    await withSession(async (ctx) => {
      const confirmed = await pauseFor(ctx, 'CONFIRM_OK approve the install');
      expect(confirmed.userPrompt).toMatchObject({
        requestId: 'ui-confirm',
        method: 'confirm',
        title: 'Approve shell command?',
        message: 'rm -rf build',
      });
      const allowed = payload(
        await ctx.client.callTool({
          name: 'agent_submit_user_reply',
          arguments: { sessionId: confirmed.sessionId, requestId: 'ui-confirm', reply: 'yes' },
        }),
      );
      expect(allowed).toMatchObject({ status: 'completed', summary: 'User confirmed the action.' });

      const denied = await pauseFor(ctx, 'CONFIRM_OK deny with text');
      const deniedResult = payload(
        await ctx.client.callTool({
          name: 'agent_submit_user_reply',
          arguments: { sessionId: denied.sessionId, requestId: 'ui-confirm', reply: 'no' },
        }),
      );
      expect(deniedResult).toMatchObject({ status: 'completed', summary: 'User denied the action.' });

      const cancelled = await pauseFor(ctx, 'CONFIRM_CANCEL stop the command');
      const cancelledResult = payload(
        await ctx.client.callTool({
          name: 'agent_submit_user_reply',
          arguments: { sessionId: cancelled.sessionId, requestId: 'ui-confirm', cancelled: true },
        }),
      );
      expect(cancelledResult).toMatchObject({ status: 'completed', summary: 'User cancelled the confirmation.' });

      const input = await pauseFor(ctx, 'INPUT_DIALOG ask for the module name');
      expect(input.userPrompt).toMatchObject({ requestId: 'ui-input', method: 'input', title: 'Project name' });
      const named = payload(
        await ctx.client.callTool({
          name: 'agent_submit_user_reply',
          arguments: { sessionId: input.sessionId, requestId: 'ui-input', reply: 'billing' },
        }),
      );
      expect(named).toMatchObject({ status: 'completed', summary: 'User reply: billing' });

      const editor = await pauseFor(ctx, 'EDITOR_DIALOG revise the note');
      expect(editor.userPrompt).toMatchObject({ requestId: 'ui-editor', method: 'editor', title: 'Edit the note' });
      const edited = payload(
        await ctx.client.callTool({
          name: 'agent_submit_user_reply',
          arguments: { sessionId: editor.sessionId, requestId: 'ui-editor', reply: 'Ship REST.' },
        }),
      );
      expect(edited).toMatchObject({ status: 'completed', summary: 'User reply: Ship REST.' });

      const lines = await transcript(ctx.workspace);
      expect(lines).toContainEqual({ type: 'extension_ui_response', id: 'ui-confirm', confirmed: true });
      expect(lines).toContainEqual({ type: 'extension_ui_response', id: 'ui-confirm', confirmed: false });
      expect(lines).toContainEqual({ type: 'extension_ui_response', id: 'ui-confirm', cancelled: true });
      expect(lines).toContainEqual({ type: 'extension_ui_response', id: 'ui-input', value: 'billing' });
      expect(lines).toContainEqual({ type: 'extension_ui_response', id: 'ui-editor', value: 'Ship REST.' });
    }, { maxConcurrentSessions: 8 });
  });

  it('pauses for advice, includes a bounded diff, and resumes with agent_submit_advice', async () => {
    await withSession(async (ctx) => {
      const changed = path.join(ctx.workspace, 'src', 'changed.ts');
      await mkdir(path.join(ctx.workspace, 'src'));
      await writeFile(changed, 'export const value = 1;\n');
      await git(ctx.workspace, ['init']);
      await git(ctx.workspace, ['add', 'src/changed.ts']);
      await git(ctx.workspace, ['commit', '-m', 'init']);
      await writeFile(changed, 'export const value = 2; // ADVICE_DIFF_MARKER\n');

      const paused = payload(
        await ctx.client.callTool({
          name: 'agent_start_session',
          arguments: {
            task: 'ADVICE_PAUSE how should overflow work',
            workspaceRoot: ctx.workspace,
            maxAdviceCalls: 2,
          },
        }),
      );
      expect(paused).toMatchObject({
        status: 'needs_advice',
        modifiedFiles: ['src/changed.ts'],
        adviceRequest: {
          requestId: 'advice-1',
          trigger: 'model_request',
          question: 'How should add handle overflow?',
          whatTried: 'Tried returning a + b',
          error: 'TypeError: overflow',
          relevantFiles: ['src/math.ts'],
        },
      });
      expect(paused.userPrompt).toBeUndefined();
      expect(String(paused.nextAction)).toContain('agent_submit_advice');
      const adviceRequest = paused.adviceRequest as { diff?: string; diffTruncated?: boolean };
      expect(adviceRequest.diff).toContain('ADVICE_DIFF_MARKER');
      expect(adviceRequest.diffTruncated).toBeUndefined();
      const env = await envDump(ctx.workspace);
      expect(env.AGENT_PI_MAX_ADVICE_CALLS).toBe('2');

      const sessionId = String(paused.sessionId);
      const listed = payload(
        await ctx.client.callTool({
          name: 'agent_list_sessions',
          arguments: { status: 'needs_advice' },
        }),
      );
      expect(listed.sessions).toHaveLength(1);

      const userReply = await ctx.client.callTool({
        name: 'agent_submit_user_reply',
        arguments: { sessionId, requestId: 'advice-1', reply: 'use bigint' },
      });
      expect(failure(userReply).code).toBe('INVALID_STATE');
      const follow = await ctx.client.callTool({
        name: 'agent_send_message',
        arguments: { sessionId, message: 'too soon' },
      });
      expect(failure(follow).code).toBe('INVALID_STATE');
      const wrong = await ctx.client.callTool({
        name: 'agent_submit_advice',
        arguments: { sessionId, requestId: 'nope', advice: 'use bigint' },
      });
      expect(failure(wrong).code).toBe('VALIDATION_ERROR');
      const missing = await ctx.client.callTool({
        name: 'agent_submit_advice',
        arguments: { sessionId, requestId: 'advice-1' },
      });
      expect(failure(missing).code).toBe('VALIDATION_ERROR');

      const resumed = payload(
        await ctx.client.callTool({
          name: 'agent_submit_advice',
          arguments: { sessionId, requestId: 'advice-1', advice: 'Compare with BigInt.' },
        }),
      );
      expect(resumed).toMatchObject({
        sessionId,
        status: 'completed',
        summary: 'Advice applied: Compare with BigInt.',
      });
      expect(resumed.adviceRequest).toBeUndefined();
      const lines = await transcript(ctx.workspace);
      expect(lines).toContainEqual({
        type: 'extension_ui_response',
        id: 'advice-1',
        value: 'Compare with BigInt.',
      });

      const again = payload(
        await ctx.client.callTool({
          name: 'agent_start_session',
          arguments: { task: 'ADVICE_PAUSE once more', workspaceRoot: ctx.workspace },
        }),
      );
      expect(again.status).toBe('needs_advice');
      const cancelled = payload(
        await ctx.client.callTool({
          name: 'agent_submit_advice',
          arguments: { sessionId: again.sessionId, requestId: 'advice-1', cancelled: true },
        }),
      );
      expect(cancelled).toMatchObject({ status: 'completed', summary: 'Advice cancelled.' });
    }, { maxConcurrentSessions: 4 });
  });

  it('omits the diff outside a git repo and truncates a large one', async () => {
    const plain = await tempDir();
    expect(await captureWorkspaceDiff(plain, ['src/app.ts'])).toEqual({});

    const repo = await tempDir();
    const source = path.join(repo, 'src', 'changed.ts');
    await mkdir(path.join(repo, 'src'));
    await writeFile(source, 'export const value = 1;\n');
    await git(repo, ['init']);
    await git(repo, ['add', 'src/changed.ts']);
    await git(repo, ['commit', '-m', 'init']);
    await writeFile(path.join(repo, 'src', 'new.ts'), 'export const extra = true;\n');
    const untracked = await captureWorkspaceDiff(repo, ['src/new.ts']);
    expect(untracked.diff).toContain('untracked src/new.ts');
    expect(untracked.diff).toContain('export const extra = true;');

    await writeFile(source, `export const value = ${'x'.repeat(20_000)};\n`);
    const truncated = await captureWorkspaceDiff(repo, ['src/changed.ts']);
    expect(truncated.diffTruncated).toBe(true);
    expect(truncated.diff?.length).toBeLessThanOrEqual(MAX_ADVICE_DIFF_CHARS);
    expect(truncated.diff).toContain('diff truncated');
  });

  it('rejects a workspace outside AGENT_PI_WORKSPACE_ROOT', async () => {
    await withSession(async (ctx) => {
      process.env.AGENT_PI_WORKSPACE_ROOT = ctx.root;
      const outside = await tempDir();
      const rejected = await ctx.client.callTool({
        name: 'agent_start_session',
        arguments: { task: 'read secrets', workspaceRoot: outside },
      });
      expect(failure(rejected).code).toBe('VALIDATION_ERROR');
      await expect(readFile(path.join(outside, 'fake-pi.pid'))).rejects.toThrow();

      const allowed = payload(
        await ctx.client.callTool({
          name: 'agent_start_session',
          arguments: {
            task: 'IMAGE_ATTACH stay inside the root',
            workspaceRoot: ctx.workspace,
            attachments: [{ mimeType: 'image/png', data: 'cccc' }],
          },
        }),
      );
      expect(allowed.status).toBe('completed');
    });
  });

  it('defaults workspaceRoot to AGENT_PI_WORKSPACE_ROOT and emits progress notifications when requested', async () => {
    await withSession(async (ctx) => {
      process.env.AGENT_PI_WORKSPACE_ROOT = ctx.workspace;
      const progressEvents: Array<{ progress: number; message?: string }> = [];
      const started = payload(
        await ctx.client.callTool(
          {
            name: 'agent_start_session',
            arguments: {
              task: 'Decide the public API style and implement it.',
            },
          },
          {
            onprogress: (progress) => {
              progressEvents.push({ progress: progress.progress, message: progress.message });
            },
          },
        ),
      );
      expect(started).toMatchObject({
        status: 'awaiting_user_input',
        workspaceRoot: ctx.workspaceReal,
      });
      expect(progressEvents.length).toBeGreaterThanOrEqual(2);
      expect(progressEvents[0]).toMatchObject({ progress: 1, message: 'Starting Pi session' });
      expect(progressEvents.some((event) => event.message !== undefined && event.message.includes('tool'))).toBe(true);
    });
  });

  it('returns a failed turn when Pi never finishes', async () => {
    await withSession(async (ctx) => {
      const hung = payload(
        await ctx.client.callTool({
          name: 'agent_start_session',
          arguments: { task: 'HANG_TURN wait forever', workspaceRoot: ctx.workspace, turnTimeoutMs: 300 },
        }),
      );
      expect(hung.status).toBe('failed');
      expect(String(hung.error)).toMatch(/timed out/i);
    });
  });

  it('refuses to start when bwrap was requested but is unavailable', async () => {
    await withSession(
      async (ctx) => {
        const result = await ctx.client.callTool({
          name: 'agent_start_session',
          arguments: { task: 'IMAGE_ATTACH should not spawn', workspaceRoot: ctx.workspace },
        });
        expect(failure(result).code).toBe('PI_UNAVAILABLE');
        await expect(readFile(path.join(ctx.workspace, 'fake-pi.pid'))).rejects.toThrow();
      },
      { sandboxMode: 'bwrap', bwrapAvailable: false },
    );
  });

  it('rejects a new session when the concurrency limit is reached', async () => {
    await withSession(
      async (ctx) => {
        const first = await pauseFor(ctx, 'Hold the only slot');
        const second = await ctx.client.callTool({
          name: 'agent_start_session',
          arguments: { task: 'IMAGE_ATTACH second', workspaceRoot: ctx.workspace },
        });
        expect(failure(second).code).toBe('CONFLICT');
        const still = payload(
          await ctx.client.callTool({ name: 'agent_get_session', arguments: { sessionId: first.sessionId } }),
        );
        expect(still.status).toBe('awaiting_user_input');
      },
      { maxConcurrentSessions: 1 },
    );
  });

  it('cancelSession and closeAll leave no child process behind', async () => {
    await withSession(async (ctx) => {
      const paused = await pauseFor(ctx, 'Wait so cancel can kill the child');
      const pid = await pidOf(ctx.workspace);
      expect(alive(pid)).toBe(true);
      const cancelled = payload(
        await ctx.client.callTool({
          name: 'agent_cancel_session',
          arguments: { sessionId: paused.sessionId },
        }),
      );
      expect(cancelled).toMatchObject({ sessionId: paused.sessionId, status: 'cancelled' });
      expect(alive(pid)).toBe(false);

      const again = await pauseFor(ctx, 'Wait so closeAll can kill the child');
      const secondPid = await pidOf(ctx.workspace);
      expect(secondPid).not.toBe(pid);
      expect(alive(secondPid)).toBe(true);
      await ctx.sessions.closeAll();
      expect(alive(secondPid)).toBe(false);
      const missing = await ctx.client.callTool({
        name: 'agent_get_session',
        arguments: { sessionId: again.sessionId },
      });
      expect(failure(missing).code).toBe('NOT_FOUND');
    });
  });

  it('reaps an idle session and kills its process', async () => {
    await withSession(
      async (ctx) => {
        await pauseFor(ctx, 'Sit idle until reaped');
        const pid = await pidOf(ctx.workspace);
        expect(alive(pid)).toBe(true);
        await sleep(400);
        const listed = payload(await ctx.client.callTool({ name: 'agent_list_sessions', arguments: {} }));
        expect(listed.sessions).toEqual([]);
        expect(alive(pid)).toBe(false);
      },
      { idleTimeoutMs: 200 },
    );
  });
});

interface SessionCtx {
  client: Client;
  server: McpServer;
  sessions: PiSessionManager;
  logs: string[];
  root: string;
  workspace: string;
  workspaceReal: string;
  agentDir: string;
  agentDirReal: string;
  webConfigPath: string;
}

interface SetupOptions {
  maxConcurrentSessions?: number;
  idleTimeoutMs?: number;
  sandboxMode?: 'auto' | 'bwrap' | 'none';
  bwrapAvailable?: boolean;
}

async function withSession(run: (ctx: SessionCtx) => Promise<void>, options: SetupOptions = {}): Promise<void> {
  const ctx = await setup(options);
  const stdout = spyWrite(process.stdout);
  try {
    await run(ctx);
    const leaked = stdout.chunks.filter((chunk) => chunk.includes('jsonrpc') || chunk.includes('"msg"'));
    expect(leaked).toEqual([]);
  } finally {
    stdout.restore();
    await ctx.client.close().catch(() => undefined);
    await ctx.sessions.closeAll().catch(() => undefined);
    await ctx.server.close().catch(() => undefined);
  }
}

async function setup(options: SetupOptions): Promise<SessionCtx> {
  delete process.env.AGENT_PI_WORKSPACE_ROOT;
  delete process.env.AGENT_PI_PI_BIN;
  delete process.env.AGENT_PI_PI_AGENT_DIR;
  delete process.env.PI_CODING_AGENT_DIR;
  delete process.env.AGENT_PI_SANDBOX;

  const root = await tempDir();
  const workspace = path.join(root, 'workspace');
  const agentDir = path.join(root, 'agent');
  await mkdir(workspace);
  await mkdir(agentDir);
  const logs: string[] = [];
  const logger = createLogger({
    level: 'debug',
    stream: {
      write(chunk: string) {
        logs.push(String(chunk));
        return true;
      },
    } as NodeJS.WritableStream,
  });
  const webConfig = new WebConfigStore(path.join(root, 'web-config.json'));
  const sessions = new PiSessionManager({
    logger,
    webConfigPath: webConfig.filePath,
    piBin: FAKE_PI,
    agentDir,
    sandboxMode: options.sandboxMode ?? 'none',
    bwrapAvailable: options.bwrapAvailable ?? false,
    maxConcurrentSessions: options.maxConcurrentSessions,
    idleTimeoutMs: options.idleTimeoutMs,
  });
  managers.push(sessions);
  const server = createMcpServer({ logger, webConfig, sessions, piBin: FAKE_PI, agentDir });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'agent-pi-test', version: '0.0.0' });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const { realpath } = await import('node:fs/promises');
  return {
    client,
    server,
    sessions,
    logs,
    root,
    workspace,
    workspaceReal: await realpath(workspace),
    agentDir,
    agentDirReal: await realpath(agentDir),
    webConfigPath: webConfig.filePath,
  };
}

async function pauseFor(ctx: SessionCtx, task: string): Promise<Record<string, unknown> & { sessionId: string }> {
  const started = payload(
    await ctx.client.callTool({
      name: 'agent_start_session',
      arguments: { task, workspaceRoot: ctx.workspace },
    }),
  );
  expect(started.status).toBe('awaiting_user_input');
  return started as Record<string, unknown> & { sessionId: string };
}

function payload(result: { isError?: boolean; structuredContent?: unknown }): Record<string, unknown> {
  expect(result.isError).not.toBe(true);
  if (result.structuredContent === null || typeof result.structuredContent !== 'object') {
    throw new Error(`missing structuredContent: ${JSON.stringify(result)}`);
  }
  return result.structuredContent as Record<string, unknown>;
}

function failure(result: { isError?: boolean; structuredContent?: unknown }): { code: string; message: string } {
  expect(result.isError).toBe(true);
  const body = result.structuredContent as { error?: { code?: string; message?: string } } | undefined;
  return { code: body?.error?.code ?? '', message: body?.error?.message ?? '' };
}

async function transcript(workspace: string): Promise<Array<Record<string, unknown>>> {
  const text = await readFile(path.join(workspace, 'fake-pi-transcript.jsonl'), 'utf8');
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function envDump(workspace: string): Promise<{
  cwd: string;
  argv: string[];
  AGENT_PI_SESSION_WORKSPACE: string;
  AGENT_PI_SESSION_SHELL_MODE: string;
  AGENT_PI_SESSION_ENABLE_WEB: string;
  AGENT_PI_WEB_CONFIG_PATH: string;
  AGENT_PI_MODIFIED_FILES_LOG: string | null;
  AGENT_PI_MAX_ADVICE_CALLS: string | null;
  AGENT_PI_STUCK_REPEAT_THRESHOLD: string | null;
  AGENT_PI_STUCK_ERROR_THRESHOLD: string | null;
  PI_CODING_AGENT_DIR: string | null;
}> {
  return JSON.parse(await readFile(path.join(workspace, 'fake-pi-env.json'), 'utf8')) as {
    cwd: string;
    argv: string[];
    AGENT_PI_SESSION_WORKSPACE: string;
    AGENT_PI_SESSION_SHELL_MODE: string;
    AGENT_PI_SESSION_ENABLE_WEB: string;
    AGENT_PI_WEB_CONFIG_PATH: string;
    AGENT_PI_MODIFIED_FILES_LOG: string | null;
    AGENT_PI_MAX_ADVICE_CALLS: string | null;
    AGENT_PI_STUCK_REPEAT_THRESHOLD: string | null;
    AGENT_PI_STUCK_ERROR_THRESHOLD: string | null;
    PI_CODING_AGENT_DIR: string | null;
  };
}

async function pidOf(workspace: string): Promise<number> {
  const text = await readFile(path.join(workspace, 'fake-pi.pid'), 'utf8');
  return Number(text.trim());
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

function git(cwd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      args,
      {
        cwd,
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_AUTHOR_NAME: 'agent-pi',
          GIT_AUTHOR_EMAIL: 'agent-pi@example.com',
          GIT_COMMITTER_NAME: 'agent-pi',
          GIT_COMMITTER_EMAIL: 'agent-pi@example.com',
        },
      },
      (error) => {
        if (error) reject(error);
        else resolve();
      },
    );
  });
}

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agent-pi-'));
  tempDirs.push(dir);
  return dir;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function snapshotEnv(): Record<string, string | undefined> {
  const snap: Record<string, string | undefined> = {};
  for (const key of ENV_KEYS) snap[key] = process.env[key];
  return snap;
}

function restoreEnv(snap: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(snap)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

function spyWrite(stream: NodeJS.WriteStream): { chunks: string[]; restore: () => void } {
  const chunks: string[] = [];
  const original = stream.write;
  stream.write = ((chunk: unknown, encoding?: unknown, cb?: unknown) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8'));
    if (typeof encoding === 'function') return original.call(stream, chunk as never, encoding as never);
    return original.call(stream, chunk as never, encoding as never, cb as never);
  }) as typeof stream.write;
  return {
    chunks,
    restore() {
      stream.write = original;
    },
  };
}
