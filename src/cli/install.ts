import { execFile } from 'node:child_process';
import { access, constants, cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

export const SERVER_NAME = 'agent-pi';
export const CLAUDE_TOOL_PATTERN = `mcp__${SERVER_NAME}__*`;
/** Matches agent-pi's default turn timeout so long local-model turns do not hit Claude Code's idle timeout. */
export const CLAUDE_TIMEOUT_MS = 600_000;

export const CLIENTS = ['cursor', 'claude'] as const;
export type Client = (typeof CLIENTS)[number];
export const SCOPES = ['project', 'user', 'local'] as const;
export type Scope = (typeof SCOPES)[number];
export const SHELL_MODES = ['workspace', 'readonly', 'disabled'] as const;
export type ShellMode = (typeof SHELL_MODES)[number];
export const SANDBOX_MODES = ['auto', 'bwrap', 'none'] as const;
export type SandboxMode = (typeof SANDBOX_MODES)[number];

export interface InstallOptions {
  client: Client;
  scope: Scope;
  /** Absolute path of the project to connect (project and local scopes). */
  workspace: string;
  piBin: string;
  /** How the client starts the server. */
  launch: Launch;
  shellMode: ShellMode;
  sandbox: SandboxMode;
  allowTools: boolean;
  skill: boolean;
}

export type UninstallOptions = Pick<InstallOptions, 'client' | 'scope' | 'workspace' | 'skill'>;

export interface CliEnv {
  home: string;
  /** Directory holding the /agent-pi skill (commands/agent-pi). */
  skillSource: string;
}

type JsonObject = Record<string, unknown>;

export type Action =
  | { kind: 'edit-json'; file: string; describe: string; apply: (doc: JsonObject) => boolean }
  | { kind: 'exec'; command: string; args: string[]; cwd: string; describe: string; ignoreFailure?: boolean }
  | { kind: 'copy-dir'; from: string; to: string; describe: string }
  | { kind: 'remove-dir'; target: string; describe: string };

export class CliError extends Error {}

export interface Launch {
  command: string;
  args: string[];
}

/** True when the package runs from npx's cache, which npm may clear at any time. */
export function isNpxCache(serverEntry: string): boolean {
  return serverEntry.split(/[\\/]/).includes('_npx');
}

/**
 * The command a client runs to start the server. A global or source install is launched directly with the
 * current Node.js; a copy in npx's cache is not a stable path, so the client goes back through npx.
 */
export function resolveLaunch(serverEntry: string, nodeBin: string, npxBin: string): Launch {
  if (isNpxCache(serverEntry)) return { command: npxBin, args: ['-y', SERVER_NAME] };
  return { command: nodeBin, args: [serverEntry] };
}

export function assertSupported(client: Client, scope: Scope, allowTools = false): void {
  if (client === 'cursor' && scope === 'local') {
    throw new CliError('--scope local is only available for Claude Code; use project or user for Cursor.');
  }
  if (client === 'cursor' && allowTools) {
    throw new CliError('--allow-tools only applies to Claude Code; approve tools in Cursor settings instead.');
  }
}

function serverEnv(options: InstallOptions, workspaceRoot: string): Record<string, string> {
  return {
    AGENT_PI_WORKSPACE_ROOT: workspaceRoot,
    AGENT_PI_PI_BIN: options.piBin,
    AGENT_PI_SHELL_MODE: options.shellMode,
    AGENT_PI_SANDBOX: options.sandbox,
    AGENT_PI_LOG_LEVEL: 'info',
  };
}

/** The mcpServers entry written for a client and scope. */
export function buildServerEntry(options: InstallOptions): JsonObject {
  if (options.client === 'cursor') {
    // A user-wide Cursor entry cannot name one project; Cursor substitutes the open folder.
    const root = options.scope === 'user' ? '${workspaceFolder}' : options.workspace;
    return { command: options.launch.command, args: options.launch.args, env: serverEnv(options, root) };
  }
  // Claude Code starts stdio servers in the project directory, so "." jails Pi to the project it runs in.
  const root = options.scope === 'local' ? options.workspace : '.';
  return {
    type: 'stdio',
    command: options.launch.command,
    args: options.launch.args,
    timeout: CLAUDE_TIMEOUT_MS,
    env: serverEnv(options, root),
  };
}

function isObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function objectAt(doc: JsonObject, key: string): JsonObject {
  const existing = doc[key];
  if (existing === undefined) {
    const created: JsonObject = {};
    doc[key] = created;
    return created;
  }
  if (!isObject(existing)) throw new CliError(`expected "${key}" to be a JSON object`);
  return existing;
}

function arrayAt(doc: JsonObject, key: string): unknown[] {
  const existing = doc[key];
  if (existing === undefined) {
    const created: unknown[] = [];
    doc[key] = created;
    return created;
  }
  if (!Array.isArray(existing)) throw new CliError(`expected "${key}" to be a JSON array`);
  return existing;
}

function setServer(entry: JsonObject): (doc: JsonObject) => boolean {
  return (doc) => {
    const servers = objectAt(doc, 'mcpServers');
    if (JSON.stringify(servers[SERVER_NAME]) === JSON.stringify(entry)) return false;
    servers[SERVER_NAME] = entry;
    return true;
  };
}

function deleteServer(doc: JsonObject): boolean {
  const servers = doc.mcpServers;
  if (!isObject(servers) || !(SERVER_NAME in servers)) return false;
  delete servers[SERVER_NAME];
  return true;
}

function addUnique(list: unknown[], value: string): boolean {
  if (list.includes(value)) return false;
  list.push(value);
  return true;
}

function removeValue(doc: JsonObject, key: string, value: string): boolean {
  const list = doc[key];
  if (!Array.isArray(list) || !list.includes(value)) return false;
  doc[key] = list.filter((item) => item !== value);
  return true;
}

function allowClaudeTools(enableMcpJson: boolean): (doc: JsonObject) => boolean {
  return (doc) => {
    let changed = addUnique(arrayAt(objectAt(doc, 'permissions'), 'allow'), CLAUDE_TOOL_PATTERN);
    if (enableMcpJson) changed = addUnique(arrayAt(doc, 'enabledMcpjsonServers'), SERVER_NAME) || changed;
    return changed;
  };
}

function disallowClaudeTools(doc: JsonObject): boolean {
  const permissions = doc.permissions;
  const fromAllow = isObject(permissions) ? removeValue(permissions, 'allow', CLAUDE_TOOL_PATTERN) : false;
  const fromEnabled = removeValue(doc, 'enabledMcpjsonServers', SERVER_NAME);
  return fromAllow || fromEnabled;
}

function skillDir(client: Client, scope: Scope, workspace: string, env: CliEnv): string {
  const base = scope === 'user' ? env.home : workspace;
  return path.join(base, client === 'cursor' ? '.cursor' : '.claude', 'skills', SERVER_NAME);
}

function claudeSettingsFile(scope: Scope, workspace: string, env: CliEnv): string {
  return scope === 'user'
    ? path.join(env.home, '.claude', 'settings.json')
    : path.join(workspace, '.claude', 'settings.local.json');
}

function claudeRemove(scope: Scope, workspace: string, ignoreFailure: boolean): Action {
  return {
    kind: 'exec',
    command: 'claude',
    args: ['mcp', 'remove', '--scope', scope, SERVER_NAME],
    cwd: workspace,
    describe: `remove any existing "${SERVER_NAME}" from Claude Code ${scope} config`,
    ignoreFailure,
  };
}

export function planInstall(options: InstallOptions, env: CliEnv): Action[] {
  assertSupported(options.client, options.scope, options.allowTools);
  const entry = buildServerEntry(options);
  const actions: Action[] = [];

  if (options.client === 'cursor') {
    const file =
      options.scope === 'user'
        ? path.join(env.home, '.cursor', 'mcp.json')
        : path.join(options.workspace, '.cursor', 'mcp.json');
    actions.push({ kind: 'edit-json', file, describe: `add "${SERVER_NAME}" to ${file}`, apply: setServer(entry) });
  } else if (options.scope === 'project') {
    const file = path.join(options.workspace, '.mcp.json');
    actions.push({ kind: 'edit-json', file, describe: `add "${SERVER_NAME}" to ${file}`, apply: setServer(entry) });
  } else {
    // Claude Code owns ~/.claude.json and rewrites it while running, so user and local scopes go through its CLI.
    actions.push(claudeRemove(options.scope, options.workspace, true), {
      kind: 'exec',
      command: 'claude',
      args: ['mcp', 'add-json', '--scope', options.scope, SERVER_NAME, JSON.stringify(entry)],
      cwd: options.workspace,
      describe: `add "${SERVER_NAME}" to Claude Code ${options.scope} config`,
    });
  }

  if (options.allowTools) {
    const file = claudeSettingsFile(options.scope, options.workspace, env);
    actions.push({
      kind: 'edit-json',
      file,
      describe: `allow ${CLAUDE_TOOL_PATTERN} in ${file}`,
      apply: allowClaudeTools(options.scope === 'project'),
    });
  }

  if (options.skill) {
    const to = skillDir(options.client, options.scope, options.workspace, env);
    actions.push({ kind: 'copy-dir', from: env.skillSource, to, describe: `install the /agent-pi skill to ${to}` });
  }
  return actions;
}

export function planUninstall(options: UninstallOptions, env: CliEnv): Action[] {
  assertSupported(options.client, options.scope);
  const actions: Action[] = [];

  if (options.client === 'cursor') {
    const file =
      options.scope === 'user'
        ? path.join(env.home, '.cursor', 'mcp.json')
        : path.join(options.workspace, '.cursor', 'mcp.json');
    actions.push({ kind: 'edit-json', file, describe: `remove "${SERVER_NAME}" from ${file}`, apply: deleteServer });
  } else {
    if (options.scope === 'project') {
      const file = path.join(options.workspace, '.mcp.json');
      actions.push({ kind: 'edit-json', file, describe: `remove "${SERVER_NAME}" from ${file}`, apply: deleteServer });
    } else {
      actions.push(claudeRemove(options.scope, options.workspace, true));
    }
    const settings = claudeSettingsFile(options.scope, options.workspace, env);
    actions.push({
      kind: 'edit-json',
      file: settings,
      describe: `remove the ${CLAUDE_TOOL_PATTERN} permission from ${settings}`,
      apply: disallowClaudeTools,
    });
  }

  if (options.skill) {
    const target = skillDir(options.client, options.scope, options.workspace, env);
    actions.push({ kind: 'remove-dir', target, describe: `remove the /agent-pi skill from ${target}` });
  }
  return actions;
}

export type ExecFn = (command: string, args: string[], cwd: string) => Promise<{ stdout: string; stderr: string }>;

export const defaultExec: ExecFn = (command, args, cwd) =>
  new Promise((resolve, reject) => {
    execFile(command, args, { cwd, encoding: 'utf8' }, (error, stdout, stderr) => {
      if (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const message =
          code === 'ENOENT'
            ? `"${command}" was not found on PATH. Install it, or use --scope project to write the config file directly.`
            : `${command} ${args.slice(0, 2).join(' ')} failed: ${(stderr || error.message).trim()}`;
        reject(new CliError(message));
        return;
      }
      resolve({ stdout, stderr });
    });
  });

async function exists(target: string): Promise<boolean> {
  try {
    await access(target, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

async function editJson(file: string, apply: (doc: JsonObject) => boolean, dryRun: boolean): Promise<boolean> {
  let doc: JsonObject = {};
  if (await exists(file)) {
    const text = await readFile(file, 'utf8');
    if (text.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new CliError(`${file} is not valid JSON (${reason}); fix or remove it and run again. Nothing was changed.`);
      }
      if (!isObject(parsed)) throw new CliError(`${file} must contain a JSON object. Nothing was changed.`);
      doc = parsed;
    }
  }
  let changed: boolean;
  try {
    changed = apply(doc);
  } catch (error) {
    if (error instanceof CliError) throw new CliError(`${file}: ${error.message}`);
    throw error;
  }
  if (changed && !dryRun) {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  }
  return changed;
}

export interface RunOptions {
  dryRun: boolean;
  exec?: ExecFn;
  log: (line: string) => void;
}

export async function runActions(actions: Action[], { dryRun, exec = defaultExec, log }: RunOptions): Promise<void> {
  const prefix = dryRun ? '[dry run] would ' : '';
  for (const action of actions) {
    switch (action.kind) {
      case 'edit-json': {
        const changed = await editJson(action.file, action.apply, dryRun);
        log(changed ? `${prefix}${action.describe}` : `unchanged: ${action.describe}`);
        break;
      }
      case 'exec': {
        if (dryRun) {
          log(`${prefix}${action.describe}`);
          break;
        }
        try {
          await exec(action.command, action.args, action.cwd);
          log(action.describe);
        } catch (error) {
          if (!action.ignoreFailure) throw error;
          if (error instanceof CliError && error.message.includes('was not found on PATH')) throw error;
          log(`unchanged: ${action.describe} (none configured)`);
        }
        break;
      }
      case 'copy-dir': {
        if (!dryRun) {
          await mkdir(path.dirname(action.to), { recursive: true });
          await cp(action.from, action.to, { recursive: true, force: true });
        }
        log(`${prefix}${action.describe}`);
        break;
      }
      case 'remove-dir': {
        if (!(await exists(action.target))) {
          log(`unchanged: ${action.describe} (not installed)`);
          break;
        }
        if (!dryRun) await rm(action.target, { recursive: true, force: true });
        log(`${prefix}${action.describe}`);
        break;
      }
    }
  }
}

/** First executable named `bin` on PATH. */
export async function findOnPath(bin: string, pathEnv = process.env.PATH ?? ''): Promise<string | undefined> {
  for (const dir of pathEnv.split(path.delimiter)) {
    if (dir.length === 0) continue;
    const candidate = path.join(dir, bin);
    try {
      await access(candidate, constants.X_OK);
      if ((await stat(candidate)).isFile()) return candidate;
    } catch {
      // keep looking
    }
  }
  return undefined;
}
