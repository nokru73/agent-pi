import { readFileSync } from 'node:fs';
import { access, constants, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  CLIENTS,
  CliError,
  type Client,
  type CliEnv,
  type ExecFn,
  findOnPath,
  isNpxCache,
  planInstall,
  planUninstall,
  resolveLaunch,
  runActions,
  SANDBOX_MODES,
  type SandboxMode,
  SCOPES,
  type Scope,
  SERVER_NAME,
  SHELL_MODES,
  type ShellMode,
} from './install.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const packageRoot = path.resolve(here, '../..');

const HELP = `Usage:
  agent-pi                              Start the stdio MCP server (Cursor and Claude Code run this)
  agent-pi install <cursor|claude>      Connect agent-pi to Cursor or Claude Code
  agent-pi uninstall <cursor|claude>    Disconnect it again

Options:
  --scope <scope>        project (default): this project only, written to its .cursor/mcp.json or .mcp.json
                         user: every project (~/.cursor/mcp.json, or Claude Code's user config)
                         local: Claude Code only; this project, kept out of the repo
  --workspace <dir>      Project to connect (default: current directory)
  --pi-bin <path>        Pi binary (default: pi on PATH)
  --node <path>          Node.js binary the client should run (default: the one running this command)
  --shell-mode <mode>    workspace (default), readonly or disabled
  --sandbox <mode>       auto (default), bwrap or none
  --allow-tools          Claude Code only: pre-approve the mcp__agent-pi__* tools
  --no-skill             Do not install or remove the /agent-pi skill
  --dry-run              Show what would change without writing anything
  -h, --help             Show this help
  -v, --version          Show the version

Examples:
  agent-pi install cursor
  agent-pi install claude --scope user --allow-tools
  agent-pi uninstall claude --scope user
`;

function readVersion(): string {
  try {
    const pkg = JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8')) as { version?: string };
    return pkg.version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

function oneOf<T extends string>(flag: string, value: string | undefined, allowed: readonly T[], fallback: T): T {
  if (value === undefined) return fallback;
  if ((allowed as readonly string[]).includes(value)) return value as T;
  throw new CliError(`${flag} must be one of: ${allowed.join(', ')} (got "${value}")`);
}

async function isDirectory(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory();
  } catch {
    return false;
  }
}

async function isFile(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isFile();
  } catch {
    return false;
  }
}

async function isExecutable(target: string): Promise<boolean> {
  try {
    await access(target, constants.X_OK);
    return (await stat(target)).isFile();
  } catch {
    return false;
  }
}

export interface CliDeps {
  env?: Partial<CliEnv>;
  exec?: ExecFn;
  cwd?: string;
  /** Compiled server the client should launch; defaults to this package's dist/index.js. */
  serverEntry?: string;
  out?: (line: string) => void;
  err?: (line: string) => void;
}

export async function runCli(argv: string[], deps: CliDeps = {}): Promise<number> {
  const out = deps.out ?? ((line: string) => process.stdout.write(`${line}\n`));
  const err = deps.err ?? ((line: string) => process.stderr.write(`${line}\n`));

  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        scope: { type: 'string' },
        workspace: { type: 'string' },
        'pi-bin': { type: 'string' },
        node: { type: 'string' },
        'shell-mode': { type: 'string' },
        sandbox: { type: 'string' },
        'allow-tools': { type: 'boolean', default: false },
        'no-skill': { type: 'boolean', default: false },
        'dry-run': { type: 'boolean', default: false },
        help: { type: 'boolean', short: 'h', default: false },
        version: { type: 'boolean', short: 'v', default: false },
      },
    });

    if (values.version) {
      out(readVersion());
      return 0;
    }
    const [command, clientArg, ...extra] = positionals;
    if (values.help || command === undefined || command === 'help') {
      out(HELP);
      return 0;
    }
    if (command !== 'install' && command !== 'uninstall') {
      throw new CliError(`unknown command "${command}"`);
    }
    if (clientArg === undefined) throw new CliError(`${command} needs a client: ${CLIENTS.join(' or ')}`);
    if (extra.length > 0) throw new CliError(`unexpected argument "${extra[0]}"`);
    const client = oneOf<Client>('client', clientArg, CLIENTS, 'cursor');
    const scope = oneOf<Scope>('--scope', values.scope, SCOPES, 'project');

    const workspace = path.resolve(deps.cwd ?? process.cwd(), values.workspace ?? '.');
    if (scope !== 'user' && !(await isDirectory(workspace))) {
      throw new CliError(`workspace ${workspace} is not a directory`);
    }
    const env: CliEnv = {
      home: deps.env?.home ?? os.homedir(),
      skillSource: deps.env?.skillSource ?? path.join(packageRoot, 'commands', SERVER_NAME),
    };
    const dryRun = values['dry-run'];
    const skill = !values['no-skill'];
    const runOptions = { dryRun, log: out, ...(deps.exec ? { exec: deps.exec } : {}) };

    if (command === 'uninstall') {
      await runActions(planUninstall({ client, scope, workspace, skill }, env), runOptions);
      if (!dryRun) out(`\nDone. ${client === 'cursor' ? 'Reload Cursor' : 'Restart Claude Code'} to drop the server.`);
      return 0;
    }

    // Same path whether this runs compiled (dist/cli) or from source via tsx (src/cli).
    const entry = deps.serverEntry ?? path.join(packageRoot, 'dist', 'index.js');
    if (!(await isFile(entry))) {
      throw new CliError(`${entry} does not exist; run "npm run build" in ${packageRoot} first.`);
    }
    let piBin: string;
    if (values['pi-bin'] !== undefined) {
      piBin = path.resolve(deps.cwd ?? process.cwd(), values['pi-bin']);
      if (!(await isExecutable(piBin))) throw new CliError(`--pi-bin ${piBin} is not an executable file`);
    } else {
      const found = await findOnPath('pi');
      if (found === undefined) {
        throw new CliError('pi was not found on PATH. Install Pi (https://pi.dev) or pass --pi-bin <path>.');
      }
      piBin = found;
    }

    const nodeBin = values.node ?? process.execPath;
    const npxSibling = path.join(path.dirname(nodeBin), 'npx');
    const launch = resolveLaunch(entry, nodeBin, (await isExecutable(npxSibling)) ? npxSibling : 'npx');
    if (isNpxCache(entry)) out(`running from npx: the client will start the server with "${launch.command} ${launch.args.join(' ')}"`);

    const actions = planInstall(
      {
        client,
        scope,
        workspace,
        piBin,
        launch,
        shellMode: oneOf<ShellMode>('--shell-mode', values['shell-mode'], SHELL_MODES, 'workspace'),
        sandbox: oneOf<SandboxMode>('--sandbox', values.sandbox, SANDBOX_MODES, 'auto'),
        allowTools: values['allow-tools'],
        skill,
      },
      env,
    );
    await runActions(actions, runOptions);
    if (!dryRun) out(`\n${nextSteps(client, scope, values['allow-tools'])}`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    err(`agent-pi: ${message}`);
    if (!(error instanceof CliError)) err('Run "agent-pi --help" for usage.');
    return 1;
  }
}

function nextSteps(client: Client, scope: Scope, allowTools: boolean): string {
  if (client === 'cursor') {
    return 'Done. Reload Cursor (or toggle agent-pi under Settings > MCP), then run /agent-pi <task> in chat.';
  }
  const lines = ['Done. Start (or restart) Claude Code in the project, then run /agent-pi <task>.'];
  if (scope === 'project' && !allowTools) {
    lines.push('Claude Code asks once to approve the project .mcp.json server; --allow-tools pre-approves it.');
  }
  return lines.join('\n');
}
