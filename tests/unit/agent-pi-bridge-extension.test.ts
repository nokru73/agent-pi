import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import agentPiBridge, {
  type BridgeEvent,
  type ExtensionAPI,
  type ExtensionContext,
  type ExtensionUIContext,
  type RegisteredTool,
  type ToolCallEventResult,
} from '../../src/pi-extension/agent-pi-bridge.js';

const tempDirs: string[] = [];
const envKeys = [
  'AGENT_PI_WORKSPACE_ROOT',
  'AGENT_PI_SESSION_WORKSPACE',
  'AGENT_PI_SESSION_SHELL_MODE',
  'AGENT_PI_MODIFIED_FILES_LOG',
  'AGENT_PI_MAX_ADVICE_CALLS',
  'AGENT_PI_STUCK_REPEAT_THRESHOLD',
  'AGENT_PI_STUCK_ERROR_THRESHOLD',
] as const;

afterEach(async () => {
  for (const key of envKeys) delete process.env[key];
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'agent-pi-bridge-'));
  tempDirs.push(dir);
  return dir;
}

function createUi(): ExtensionUIContext & {
  select: ReturnType<typeof vi.fn<(title: string, options: string[]) => Promise<string | undefined>>>;
  confirm: ReturnType<typeof vi.fn<(title: string, message: string) => Promise<boolean>>>;
  input: ReturnType<typeof vi.fn<(title: string, placeholder?: string) => Promise<string | undefined>>>;
  notify: ReturnType<typeof vi.fn<(message: string, type?: 'info' | 'warning' | 'error') => void>>;
} {
  return {
    select: vi.fn(async () => undefined),
    confirm: vi.fn(async () => false),
    input: vi.fn(async () => undefined),
    notify: vi.fn(),
  };
}

function createHarness(): {
  handlers: Map<string, Array<(event: BridgeEvent, ctx: ExtensionContext) => Promise<ToolCallEventResult | void>>>;
  tools: RegisteredTool[];
} {
  const handlers = new Map<string, Array<(event: BridgeEvent, ctx: ExtensionContext) => Promise<ToolCallEventResult | void>>>();
  const tools: RegisteredTool[] = [];
  const pi: ExtensionAPI = {
    on(event, handler) {
      const list = handlers.get(event) ?? [];
      list.push(handler);
      handlers.set(event, list);
      return () => undefined;
    },
    registerTool(tool) {
      tools.push(tool);
    },
  };
  agentPiBridge(pi);
  return { handlers, tools };
}

async function workspace(): Promise<string> {
  const parent = await tempDir();
  const dir = path.join(parent, 'ws');
  await mkdir(path.join(dir, 'src'), { recursive: true });
  await writeFile(path.join(dir, 'src', 'app.ts'), 'export const value = 1;\n');
  const root = await realpath(dir);
  process.env.AGENT_PI_SESSION_WORKSPACE = root;
  process.env.AGENT_PI_SESSION_SHELL_MODE = 'workspace';
  return root;
}

describe('agentPiBridge tool_call jail', () => {
  it('blocks out-of-workspace file and search tools and allows in-workspace paths', async () => {
    const root = await workspace();
    const { handlers } = createHarness();
    const onToolCall = handlers.get('tool_call')?.[0];
    expect(onToolCall).toBeTypeOf('function');
    if (onToolCall === undefined) return;

    const ui = createUi();
    const ctx = { ui };
    const cases: Array<{ toolName: string; outside: Record<string, unknown>; inside: Record<string, unknown> }> = [
      { toolName: 'read', outside: { path: '/etc/passwd' }, inside: { path: 'src/app.ts' } },
      { toolName: 'write', outside: { path: '../outside.txt', content: 'x' }, inside: { path: 'src/new.ts', content: 'x' } },
      { toolName: 'edit', outside: { path: path.join(root, '..', 'outside.txt') }, inside: { path: 'src/app.ts' } },
      { toolName: 'grep', outside: { path: '/etc', pattern: 'a' }, inside: { path: 'src', pattern: 'value' } },
      { toolName: 'find', outside: { path: '..', pattern: '*.ts' }, inside: { path: '.', pattern: '*.ts' } },
      { toolName: 'ls', outside: { path: '/tmp' }, inside: { path: 'src' } },
    ];

    for (const testCase of cases) {
      const blocked = await onToolCall(
        { type: 'tool_call', toolCallId: `${testCase.toolName}-out`, toolName: testCase.toolName, input: testCase.outside },
        ctx,
      );
      expect(blocked?.block).toBe(true);
      expect(blocked?.reason).toMatch(/escapes|outside|sensitive|workspace/i);

      const allowed = await onToolCall(
        { type: 'tool_call', toolCallId: `${testCase.toolName}-in`, toolName: testCase.toolName, input: testCase.inside },
        ctx,
      );
      expect(allowed?.block).not.toBe(true);
    }

    const defaultLs = await onToolCall(
      { type: 'tool_call', toolCallId: 'ls-default', toolName: 'ls', input: {} },
      ctx,
    );
    expect(defaultLs?.block).not.toBe(true);
    expect(ui.confirm).not.toHaveBeenCalled();
  });

  it('asks for confirmation before destructive shell commands', async () => {
    await workspace();
    const { handlers } = createHarness();
    const onToolCall = handlers.get('tool_call')?.[0];
    if (onToolCall === undefined) throw new Error('missing tool_call handler');

    const denied = createUi();
    denied.confirm.mockResolvedValue(false);
    const denial = await onToolCall(
      { type: 'tool_call', toolCallId: 'bash-1', toolName: 'bash', input: { command: 'rm -rf dist' } },
      { ui: denied },
    );
    expect(denied.confirm).toHaveBeenCalledTimes(1);
    expect(denied.confirm.mock.calls[0]?.[0]).toBe('Approve shell command?');
    expect(denied.confirm.mock.calls[0]?.[1]).toMatch(/rm -rf/);
    expect(denied.confirm.mock.calls[0]?.[1]).toContain('Command: rm -rf dist');
    expect(denial).toEqual({ block: true, reason: 'User denied shell command.' });

    const approved = createUi();
    approved.confirm.mockResolvedValue(true);
    const approval = await onToolCall(
      { type: 'tool_call', toolCallId: 'bash-2', toolName: 'bash', input: { command: 'rm -rf dist' } },
      { ui: approved },
    );
    expect(approved.confirm).toHaveBeenCalledTimes(1);
    expect(approval?.block).not.toBe(true);

    const blocked = createUi();
    const sudo = await onToolCall(
      { type: 'tool_call', toolCallId: 'bash-3', toolName: 'bash', input: { command: 'sudo ls' } },
      { ui: blocked },
    );
    expect(blocked.confirm).not.toHaveBeenCalled();
    expect(sudo?.block).toBe(true);
    expect(sudo?.reason).toMatch(/sudo/);
  });

  it('records successful write and edit paths and skips failed executions', async () => {
    const root = await workspace();
    const logPath = path.join(root, 'modified.log');
    process.env.AGENT_PI_MODIFIED_FILES_LOG = logPath;
    const { handlers } = createHarness();
    const onToolCall = handlers.get('tool_call')?.[0];
    const onToolEnd = handlers.get('tool_execution_end')?.[0];
    if (onToolCall === undefined || onToolEnd === undefined) throw new Error('missing handlers');
    const ctx = { ui: createUi() };

    await onToolCall(
      { type: 'tool_call', toolCallId: 'w1', toolName: 'write', input: { path: 'src/new.ts', content: 'x' } },
      ctx,
    );
    await onToolEnd({ type: 'tool_execution_end', toolCallId: 'w1', toolName: 'write', isError: false }, ctx);
    await onToolCall(
      { type: 'tool_call', toolCallId: 'e1', toolName: 'edit', input: { path: 'src/app.ts' } },
      ctx,
    );
    await onToolEnd({ type: 'tool_execution_end', toolCallId: 'e1', toolName: 'edit', isError: false }, ctx);
    await onToolCall(
      { type: 'tool_call', toolCallId: 'w2', toolName: 'write', input: { path: 'src/failed.ts', content: 'x' } },
      ctx,
    );
    await onToolEnd({ type: 'tool_execution_end', toolCallId: 'w2', toolName: 'write', isError: true }, ctx);

    expect(await readFile(logPath, 'utf8')).toBe('src/new.ts\nsrc/app.ts\n');

    delete process.env.AGENT_PI_MODIFIED_FILES_LOG;
    const notifyUi = createUi();
    await onToolCall(
      { type: 'tool_call', toolCallId: 'w3', toolName: 'write', input: { path: 'src/noted.ts', content: 'x' } },
      { ui: notifyUi },
    );
    await onToolEnd(
      { type: 'tool_execution_end', toolCallId: 'w3', toolName: 'write', isError: false },
      { ui: notifyUi },
    );
    expect(notifyUi.notify).toHaveBeenCalledWith('agent-pi:modified:src/noted.ts', 'info');
  });
});

describe('ask_user tool', () => {
  it('uses select for choices and input for open questions, including cancellation', async () => {
    const { tools } = createHarness();
    const askUser = tools.find((tool) => tool.name === 'ask_user');
    expect(askUser).toBeDefined();
    if (askUser === undefined) return;
    expect(askUser.promptSnippet).toMatch(/decision|approval/i);
    expect(askUser.promptGuidelines?.join('\n')).toMatch(/ask_user/);
    expect(askUser.promptGuidelines?.join('\n')).toMatch(/decision|approval|ambiguous/i);

    const ui = createUi();
    ui.select.mockResolvedValue('REST');
    const selected = await askUser.execute(
      'ask-1',
      { question: 'Use REST or GraphQL?', context: 'Public API', options: ['REST', 'GraphQL'] },
      undefined,
      undefined,
      { ui },
    );
    expect(ui.select).toHaveBeenCalledTimes(1);
    expect(ui.input).not.toHaveBeenCalled();
    expect(ui.select.mock.calls[0]?.[0]).toContain('Use REST or GraphQL?');
    expect(ui.select.mock.calls[0]?.[0]).toContain('Public API');
    expect(ui.select.mock.calls[0]?.[1]).toEqual(['REST', 'GraphQL', 'Other (custom reply)']);
    expect(selected).toEqual({
      content: [{ type: 'text', text: 'User reply: REST' }],
      details: { answer: 'REST' },
    });

    ui.select.mockResolvedValue('use both, with REST first');
    const customValue = await askUser.execute(
      'ask-2',
      { question: 'Which style?', options: ['REST', 'GraphQL'] },
      undefined,
      undefined,
      { ui },
    );
    expect(customValue.details).toEqual({ answer: 'use both, with REST first' });

    ui.select.mockResolvedValue('Other (custom reply)');
    ui.input.mockResolvedValue('GraphQL subscriptions');
    const other = await askUser.execute(
      'ask-3',
      { question: 'Which style?', options: ['REST', 'GraphQL'] },
      undefined,
      undefined,
      { ui },
    );
    expect(ui.input).toHaveBeenCalledWith(expect.stringContaining('Which style?'), 'Enter your reply...');
    expect(other.details).toEqual({ answer: 'GraphQL subscriptions' });

    ui.select.mockResolvedValue(undefined);
    const cancelledSelect = await askUser.execute(
      'ask-4',
      { question: 'Pick one', options: ['A', 'B'] },
      undefined,
      undefined,
      { ui },
    );
    expect(cancelledSelect).toEqual({
      content: [{ type: 'text', text: 'User cancelled the question without providing an answer.' }],
      details: { cancelled: true },
    });

    ui.input.mockResolvedValue('ship it');
    const typed = await askUser.execute('ask-5', { question: 'Any notes?' }, undefined, undefined, { ui });
    expect(typed).toEqual({
      content: [{ type: 'text', text: 'User reply: ship it' }],
      details: { answer: 'ship it' },
    });

    ui.input.mockResolvedValue(undefined);
    const cancelledInput = await askUser.execute('ask-6', { question: 'Any notes?' }, undefined, undefined, { ui });
    expect(cancelledInput.details).toEqual({ cancelled: true });
    expect(cancelledInput.content[0]?.text).toBe('User cancelled the question without providing an answer.');
  });
});

describe('request_advice and stuck loops', () => {
  it('returns advisor guidance and stops after the advice limit', async () => {
    process.env.AGENT_PI_MAX_ADVICE_CALLS = '1';
    const { tools } = createHarness();
    const requestAdvice = tools.find((tool) => tool.name === 'request_advice');
    expect(requestAdvice).toBeDefined();
    if (requestAdvice === undefined) return;
    expect(requestAdvice.promptSnippet).toMatch(/ask_user/);
    expect(requestAdvice.promptGuidelines?.join('\n')).toMatch(/request_advice/);
    expect(requestAdvice.promptGuidelines?.join('\n')).toMatch(/ask_user/);

    const ui = createUi();
    ui.input.mockImplementation(async (title, placeholder) => {
      expect(placeholder).toBe('__agent_pi_advice__');
      const envelope = JSON.parse(title) as {
        trigger: string;
        question: string;
        whatTried?: string;
        error?: string;
        relevantFiles?: string[];
      };
      expect(envelope).toMatchObject({
        trigger: 'model_request',
        question: 'How should overflow be handled?',
        whatTried: 'Tried bigint',
        error: 'TypeError: overflow',
        relevantFiles: ['src/math.ts'],
      });
      return 'Compare with BigInt and keep the public signature.';
    });
    const answered = await requestAdvice.execute(
      'adv-1',
      {
        question: 'How should overflow be handled?',
        whatTried: 'Tried bigint',
        error: 'TypeError: overflow',
        relevantFiles: ['src/math.ts'],
      },
      undefined,
      undefined,
      { ui },
    );
    expect(answered).toEqual({
      content: [{ type: 'text', text: 'Advisor guidance:\nCompare with BigInt and keep the public signature.' }],
      details: { advice: 'Compare with BigInt and keep the public signature.' },
    });

    const limited = await requestAdvice.execute(
      'adv-2',
      { question: 'Another question?' },
      undefined,
      undefined,
      { ui },
    );
    expect(ui.input).toHaveBeenCalledTimes(1);
    expect(limited.content[0]?.text).toMatch(/limit/i);
    expect(limited.details).toMatchObject({ error: expect.stringMatching(/limit/i) });

    ui.input.mockResolvedValue(undefined);
    process.env.AGENT_PI_MAX_ADVICE_CALLS = '2';
    const { tools: freshTools } = createHarness();
    const fresh = freshTools.find((tool) => tool.name === 'request_advice');
    if (fresh === undefined) throw new Error('missing request_advice');
    const cancelled = await fresh.execute('adv-3', { question: 'Still stuck?' }, undefined, undefined, { ui });
    expect(cancelled.details).toEqual({ cancelled: true });
    expect(cancelled.content[0]?.text).toMatch(/cancelled/i);

    const empty = await fresh.execute('adv-4', { question: '   ' }, undefined, undefined, { ui });
    expect(empty.content[0]?.text).toMatch(/question is required/i);
  });

  it('blocks the third identical call with advisor guidance and preserves jail denials', async () => {
    await workspace();
    process.env.AGENT_PI_STUCK_REPEAT_THRESHOLD = '3';
    process.env.AGENT_PI_STUCK_ERROR_THRESHOLD = '1';
    const { handlers } = createHarness();
    const onToolCall = handlers.get('tool_call')?.[0];
    const onStart = handlers.get('agent_start')?.[0];
    if (onToolCall === undefined || onStart === undefined) throw new Error('missing handlers');
    const ui = createUi();

    const outside = await onToolCall(
      { type: 'tool_call', toolCallId: 'out-1', toolName: 'read', input: { path: '/etc/passwd' } },
      { ui },
    );
    expect(outside?.block).toBe(true);
    expect(outside?.reason).toMatch(/escapes|outside|sensitive|workspace/i);
    expect(ui.input).not.toHaveBeenCalled();

    ui.input.mockImplementation(async (title) => {
      const envelope = JSON.parse(title) as { trigger: string; question: string; recentToolCalls?: unknown[] };
      expect(envelope.trigger).toBe('stuck_loop');
      expect(envelope.question).toMatch(/Repeated the same read call 3 times/);
      expect(envelope.recentToolCalls?.length).toBeGreaterThan(0);
      return 'Read src/app.ts once, then edit it.';
    });
    const input = { path: 'src/app.ts' };
    const first = await onToolCall({ type: 'tool_call', toolCallId: 'r1', toolName: 'read', input }, { ui });
    const second = await onToolCall(
      { type: 'tool_call', toolCallId: 'r2', toolName: 'read', input: { path: 'src/app.ts' } },
      { ui },
    );
    expect(first?.block).not.toBe(true);
    expect(second?.block).not.toBe(true);
    const third = await onToolCall(
      { type: 'tool_call', toolCallId: 'r3', toolName: 'read', input: { path: 'src/app.ts' } },
      { ui },
    );
    expect(ui.input).toHaveBeenCalledTimes(1);
    expect(third).toEqual({
      block: true,
      reason: 'Paused due to stuck loop. Advisor guidance:\nRead src/app.ts once, then edit it.',
    });

    ui.input.mockResolvedValue(undefined);
    const repeat = await onToolCall(
      { type: 'tool_call', toolCallId: 'r4', toolName: 'read', input: { path: 'src/app.ts' } },
      { ui },
    );
    const repeatAgain = await onToolCall(
      { type: 'tool_call', toolCallId: 'r5', toolName: 'read', input: { path: 'src/app.ts' } },
      { ui },
    );
    const cancelled = await onToolCall(
      { type: 'tool_call', toolCallId: 'r6', toolName: 'read', input: { path: 'src/app.ts' } },
      { ui },
    );
    expect(repeat?.block).not.toBe(true);
    expect(repeatAgain?.block).not.toBe(true);
    expect(cancelled?.reason).toMatch(/cancelled/i);

    await onStart({ type: 'tool_call', toolCallId: 'start', toolName: 'read', input: {} }, { ui });
    ui.input.mockResolvedValue('Continue with the edit.');
    await onToolCall({ type: 'tool_call', toolCallId: 'r7', toolName: 'read', input: { path: 'src/app.ts' } }, { ui });
    await onToolCall({ type: 'tool_call', toolCallId: 'r8', toolName: 'read', input: { path: 'src/app.ts' } }, { ui });
    const afterReset = await onToolCall(
      { type: 'tool_call', toolCallId: 'r9', toolName: 'read', input: { path: 'src/app.ts' } },
      { ui },
    );
    expect(afterReset?.reason).toContain('Continue with the edit.');
  });

  it('pauses after consecutive tool errors and clears that streak after a success', async () => {
    await workspace();
    process.env.AGENT_PI_STUCK_REPEAT_THRESHOLD = '99';
    process.env.AGENT_PI_STUCK_ERROR_THRESHOLD = '2';
    const { handlers } = createHarness();
    const onToolCall = handlers.get('tool_call')?.[0];
    const onToolEnd = handlers.get('tool_execution_end')?.[0];
    if (onToolCall === undefined || onToolEnd === undefined) throw new Error('missing handlers');
    const ui = createUi();
    ui.input.mockResolvedValue('Stop retrying the same edit.');
    const ctx = { ui };

    await onToolCall({ type: 'tool_call', toolCallId: 'e1', toolName: 'read', input: { path: 'src/app.ts' } }, ctx);
    await onToolEnd(
      { type: 'tool_execution_end', toolCallId: 'e1', toolName: 'read', isError: true, result: { error: 'boom' } },
      ctx,
    );
    const stillAllowed = await onToolCall(
      { type: 'tool_call', toolCallId: 'e2', toolName: 'edit', input: { path: 'src/app.ts' } },
      ctx,
    );
    expect(stillAllowed?.block).not.toBe(true);
    expect(ui.input).not.toHaveBeenCalled();
    await onToolEnd(
      { type: 'tool_execution_end', toolCallId: 'e2', toolName: 'edit', isError: false },
      ctx,
    );
    await onToolCall({ type: 'tool_call', toolCallId: 'e3', toolName: 'read', input: { path: 'src/app.ts' } }, ctx);
    await onToolEnd(
      { type: 'tool_execution_end', toolCallId: 'e3', toolName: 'read', isError: true, result: 'first failure' },
      ctx,
    );
    await onToolCall({ type: 'tool_call', toolCallId: 'e4', toolName: 'write', input: { path: 'src/new.ts', content: 'x' } }, ctx);
    await onToolEnd(
      {
        type: 'tool_execution_end',
        toolCallId: 'e4',
        toolName: 'write',
        isError: true,
        result: { content: [{ type: 'text', text: 'second failure' }] },
      },
      ctx,
    );
    const paused = await onToolCall(
      { type: 'tool_call', toolCallId: 'e5', toolName: 'grep', input: { path: 'src', pattern: 'value' } },
      ctx,
    );
    expect(ui.input).toHaveBeenCalledTimes(1);
    expect(paused?.reason).toContain('Advisor guidance:');
    expect(paused?.reason).toContain('Stop retrying the same edit.');
    const title = String(ui.input.mock.calls[0]?.[0]);
    expect(title).toContain('second failure');
    expect(title).toContain('stuck_loop');
  });
});
