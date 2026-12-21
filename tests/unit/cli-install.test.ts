import { chmod, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CLAUDE_TOOL_PATTERN, type ExecFn, resolveLaunch } from '../../src/cli/install.js';
import { runCli } from '../../src/cli/main.js';

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

interface Fixture {
  home: string;
  workspace: string;
  piBin: string;
  serverEntry: string;
  skillSource: string;
  calls: { command: string; args: string[]; cwd: string }[];
  out: string[];
  err: string[];
  run: (...argv: string[]) => Promise<number>;
}

async function fixture(execImpl?: ExecFn): Promise<Fixture> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agent-pi-cli-'));
  tempDirs.push(root);
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'project');
  const piBin = path.join(root, 'bin', 'pi');
  const serverEntry = path.join(root, 'pkg', 'dist', 'index.js');
  const skillSource = path.join(root, 'pkg', 'commands', 'agent-pi');
  await Promise.all([home, workspace, path.dirname(piBin), path.dirname(serverEntry), skillSource].map((dir) => mkdir(dir, { recursive: true })));
  await writeFile(piBin, '#!/bin/sh\n');
  await chmod(piBin, 0o755);
  await writeFile(serverEntry, '');
  await writeFile(path.join(skillSource, 'SKILL.md'), '---\nname: agent-pi\n---\n');

  const calls: Fixture['calls'] = [];
  const out: string[] = [];
  const err: string[] = [];
  const exec: ExecFn = async (command, args, cwd) => {
    calls.push({ command, args, cwd });
    return execImpl ? execImpl(command, args, cwd) : { stdout: '', stderr: '' };
  };
  const run = (...argv: string[]) =>
    runCli([...argv, '--pi-bin', piBin], {
      env: { home, skillSource },
      exec,
      cwd: workspace,
      serverEntry,
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    });
  return { home, workspace, piBin, serverEntry, skillSource, calls, out, err, run };
}

async function readJson(file: string): Promise<any> {
  return JSON.parse(await readFile(file, 'utf8'));
}

async function exists(file: string): Promise<boolean> {
  return stat(file).then(
    () => true,
    () => false,
  );
}

describe('agent-pi install cursor', () => {
  it('adds the server to the project .cursor/mcp.json, keeps other servers, and installs the skill', async () => {
    const f = await fixture();
    const file = path.join(f.workspace, '.cursor', 'mcp.json');
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ mcpServers: { other: { command: 'x' } }, extra: true }));

    expect(await f.run('install', 'cursor')).toBe(0);

    const doc = await readJson(file);
    expect(doc.extra).toBe(true);
    expect(doc.mcpServers.other).toEqual({ command: 'x' });
    expect(doc.mcpServers['agent-pi']).toEqual({
      command: process.execPath,
      args: [f.serverEntry],
      env: {
        AGENT_PI_WORKSPACE_ROOT: f.workspace,
        AGENT_PI_PI_BIN: f.piBin,
        AGENT_PI_SHELL_MODE: 'workspace',
        AGENT_PI_SANDBOX: 'auto',
        AGENT_PI_LOG_LEVEL: 'info',
      },
    });
    expect(await exists(path.join(f.workspace, '.cursor', 'skills', 'agent-pi', 'SKILL.md'))).toBe(true);
    expect(f.calls).toEqual([]);
  });

  it('uses ${workspaceFolder} for the user-wide config and is idempotent', async () => {
    const f = await fixture();
    expect(await f.run('install', 'cursor', '--scope', 'user', '--no-skill', '--sandbox', 'none')).toBe(0);
    const file = path.join(f.home, '.cursor', 'mcp.json');
    const doc = await readJson(file);
    expect(doc.mcpServers['agent-pi'].env.AGENT_PI_WORKSPACE_ROOT).toBe('${workspaceFolder}');
    expect(doc.mcpServers['agent-pi'].env.AGENT_PI_SANDBOX).toBe('none');
    expect(await exists(path.join(f.home, '.cursor', 'skills'))).toBe(false);

    f.out.length = 0;
    expect(await f.run('install', 'cursor', '--scope', 'user', '--no-skill', '--sandbox', 'none')).toBe(0);
    expect(f.out[0]).toMatch(/^unchanged: /);
  });

  it('refuses to overwrite invalid JSON', async () => {
    const f = await fixture();
    const file = path.join(f.workspace, '.cursor', 'mcp.json');
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, '{ "mcpServers": { // comment\n } }');

    expect(await f.run('install', 'cursor')).toBe(1);
    expect(f.err.join('\n')).toContain('is not valid JSON');
    expect(await readFile(file, 'utf8')).toBe('{ "mcpServers": { // comment\n } }');
  });

  it('rejects Claude-only options', async () => {
    const f = await fixture();
    expect(await f.run('install', 'cursor', '--scope', 'local')).toBe(1);
    expect(await f.run('install', 'cursor', '--allow-tools')).toBe(1);
  });
});

describe('agent-pi install claude', () => {
  it('writes the project .mcp.json and settings.local.json with --allow-tools', async () => {
    const f = await fixture();
    expect(await f.run('install', 'claude', '--allow-tools')).toBe(0);

    const doc = await readJson(path.join(f.workspace, '.mcp.json'));
    expect(doc.mcpServers['agent-pi']).toMatchObject({
      type: 'stdio',
      command: process.execPath,
      args: [f.serverEntry],
      timeout: 600000,
      env: { AGENT_PI_WORKSPACE_ROOT: '.', AGENT_PI_PI_BIN: f.piBin },
    });
    const settings = await readJson(path.join(f.workspace, '.claude', 'settings.local.json'));
    expect(settings.permissions.allow).toEqual([CLAUDE_TOOL_PATTERN]);
    expect(settings.enabledMcpjsonServers).toEqual(['agent-pi']);
    expect(await exists(path.join(f.workspace, '.claude', 'skills', 'agent-pi', 'SKILL.md'))).toBe(true);
    expect(f.calls).toEqual([]);
  });

  it('registers user scope through the claude CLI, replacing an existing entry', async () => {
    const f = await fixture();
    expect(await f.run('install', 'claude', '--scope', 'user', '--allow-tools')).toBe(0);

    expect(f.calls.map((call) => call.args.slice(0, 4))).toEqual([
      ['mcp', 'remove', '--scope', 'user'],
      ['mcp', 'add-json', '--scope', 'user'],
    ]);
    const added = f.calls[1]!.args;
    expect(added[4]).toBe('agent-pi');
    expect(JSON.parse(added[5]!)).toMatchObject({ type: 'stdio', env: { AGENT_PI_WORKSPACE_ROOT: '.' } });
    const settings = await readJson(path.join(f.home, '.claude', 'settings.json'));
    expect(settings.permissions.allow).toEqual([CLAUDE_TOOL_PATTERN]);
    expect(settings.enabledMcpjsonServers).toBeUndefined();
    expect(await exists(path.join(f.home, '.claude', 'skills', 'agent-pi', 'SKILL.md'))).toBe(true);
  });

  it('keeps going when there is no previous entry to remove, and pins local scope to the workspace', async () => {
    const f = await fixture(async (_command, args) => {
      if (args[1] === 'remove') throw new Error('No MCP server found');
      return { stdout: '', stderr: '' };
    });
    expect(await f.run('install', 'claude', '--scope', 'local', '--no-skill')).toBe(0);
    expect(f.calls.every((call) => call.cwd === f.workspace)).toBe(true);
    expect(JSON.parse(f.calls[1]!.args[5]!).env.AGENT_PI_WORKSPACE_ROOT).toBe(f.workspace);
  });

  it('writes nothing in --dry-run', async () => {
    const f = await fixture();
    expect(await f.run('install', 'claude', '--allow-tools', '--dry-run')).toBe(0);
    expect(await exists(path.join(f.workspace, '.mcp.json'))).toBe(false);
    expect(await exists(path.join(f.workspace, '.claude'))).toBe(false);
    expect(f.out.every((line) => line.startsWith('[dry run]'))).toBe(true);
  });
});

describe('agent-pi uninstall', () => {
  it('removes only what install added', async () => {
    const f = await fixture();
    const settingsFile = path.join(f.workspace, '.claude', 'settings.local.json');
    await mkdir(path.dirname(settingsFile), { recursive: true });
    await writeFile(settingsFile, JSON.stringify({ permissions: { allow: ['Bash(ls)'] } }));
    expect(await f.run('install', 'claude', '--allow-tools')).toBe(0);
    await writeFile(
      path.join(f.workspace, '.mcp.json'),
      JSON.stringify({ mcpServers: { ...(await readJson(path.join(f.workspace, '.mcp.json'))).mcpServers, other: {} } }),
    );

    expect(await f.run('uninstall', 'claude')).toBe(0);

    expect((await readJson(path.join(f.workspace, '.mcp.json'))).mcpServers).toEqual({ other: {} });
    const settings = await readJson(settingsFile);
    expect(settings.permissions.allow).toEqual(['Bash(ls)']);
    expect(settings.enabledMcpjsonServers).toEqual([]);
    expect(await exists(path.join(f.workspace, '.claude', 'skills', 'agent-pi'))).toBe(false);
  });

  it('does not create files when nothing is installed', async () => {
    const f = await fixture();
    expect(await f.run('uninstall', 'cursor')).toBe(0);
    expect(await exists(path.join(f.workspace, '.cursor'))).toBe(false);
  });
});

describe('launch command', () => {
  it('runs a stable install directly and an npx-cached copy through npx', () => {
    expect(resolveLaunch('/usr/lib/node_modules/agent-pi/dist/index.js', '/usr/bin/node', '/usr/bin/npx')).toEqual({
      command: '/usr/bin/node',
      args: ['/usr/lib/node_modules/agent-pi/dist/index.js'],
    });
    expect(
      resolveLaunch('/home/u/.npm/_npx/1a2b/node_modules/agent-pi/dist/index.js', '/usr/bin/node', '/usr/bin/npx'),
    ).toEqual({ command: '/usr/bin/npx', args: ['-y', 'agent-pi'] });
  });
});

describe('agent-pi cli arguments', () => {
  it('prints help and reports bad input', async () => {
    const f = await fixture();
    expect(await f.run('--help')).toBe(0);
    expect(f.out.join('\n')).toContain('agent-pi install <cursor|claude>');
    expect(await f.run('install', 'vscode')).toBe(1);
    expect(await f.run('install')).toBe(1);
    expect(await f.run('frobnicate', 'cursor')).toBe(1);
    expect(await f.run('install', 'cursor', '--shell-mode', 'yolo')).toBe(1);
  });
});
