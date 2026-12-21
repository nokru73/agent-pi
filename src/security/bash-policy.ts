import path from 'node:path';
import { isInsideRoot } from './workspace-jail.js';

export type ShellMode = 'disabled' | 'readonly' | 'workspace';

export interface BashPolicyOptions {
  workspaceRootReal: string;
  shellMode: ShellMode;
}

export interface BashDecision {
  decision: 'allow' | 'block' | 'confirm';
  reason?: string;
}

export interface BwrapOptions {
  workspaceRootReal: string;
  agentDirReal: string;
  command: string;
  args: string[];
}

const SECRET_MARKERS = ['~/.ssh', '~/.aws', '~/.gnupg', '/etc/shadow', '/etc/passwd'] as const;

const READONLY_PREFIXES = [
  /^ls(?:\s|$)/,
  /^pwd(?:\s|$)/,
  /^cat(?:\s|$)/,
  /^head(?:\s|$)/,
  /^tail(?:\s|$)/,
  /^wc(?:\s|$)/,
  /^stat(?:\s|$)/,
  /^file(?:\s|$)/,
  /^git status(?:\s|$)/,
  /^git diff(?:\s|$)/,
  /^git log(?:\s|$)/,
  /^git show(?:\s|$)/,
  /^npm test(?:\s|$)/,
  /^pnpm test(?:\s|$)/,
  /^yarn test(?:\s|$)/,
  /^vitest(?:\s|$)/,
  /^npx vitest(?:\s|$)/,
  /^pytest(?:\s|$)/,
  /^python3? -m pytest(?:\s|$)/,
  /^rg(?:\s|$)/,
  /^grep(?:\s|$)/,
];

export function evaluateBashCommand(command: string, options: BashPolicyOptions): BashDecision {
  if (options.shellMode === 'disabled' || (options.shellMode !== 'readonly' && options.shellMode !== 'workspace')) {
    return { decision: 'block', reason: 'Shell execution is disabled for this session.' };
  }

  const trimmed = command.trim();
  if (trimmed.length === 0) {
    return { decision: 'block', reason: 'Shell command is empty.' };
  }

  const blocked = findHighRisk(trimmed, options.workspaceRootReal);
  if (blocked !== null) {
    return { decision: 'block', reason: blocked };
  }

  if (options.shellMode === 'readonly') {
    if (trimmed.includes('>')) {
      return { decision: 'block', reason: 'Output redirection is not allowed in readonly shell mode.' };
    }
    for (const segment of splitShellSegments(trimmed)) {
      if (!isReadonlyCommand(segment)) {
        return { decision: 'block', reason: 'Command is not allowed in readonly shell mode.' };
      }
    }
    return { decision: 'allow' };
  }

  const destructive = findDestructive(trimmed);
  if (destructive !== null) {
    return { decision: 'confirm', reason: destructive };
  }
  return { decision: 'allow' };
}

/**
 * Argument vector for `bwrap`. Read-only bind of `/`, then read-write binds
 * for the workspace and the Pi agent directory only.
 */
export function buildBwrapArgs(options: BwrapOptions): string[] {
  return [
    '--ro-bind',
    '/',
    '/',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--tmpfs',
    '/tmp',
    '--bind',
    options.workspaceRootReal,
    options.workspaceRootReal,
    '--bind',
    options.agentDirReal,
    options.agentDirReal,
    '--',
    options.command,
    ...options.args,
  ];
}

function findHighRisk(command: string, workspaceRootReal: string): string | null {
  const flat = unquoteShell(command);
  if (hasCommandWord(flat, 'sudo')) return 'Shell command is blocked (sudo).';
  if (hasCommandWord(flat, 'su')) return 'Shell command is blocked (su).';
  if (hasCommandWord(flat, 'doas')) return 'Shell command is blocked (doas).';
  if (/\bmkfs(?:\.[A-Za-z0-9]+)?\b/.test(flat)) return 'Shell command is blocked (mkfs).';
  if (/\bdd\s+if=/.test(flat)) return 'Shell command is blocked (dd if=).';
  if (/\bshutdown\b/.test(flat)) return 'Shell command is blocked (shutdown).';
  if (/\breboot\b/.test(flat)) return 'Shell command is blocked (reboot).';
  if (/\bcurl\b[\s\S]*?\|\s*(?:sh|bash|zsh)\b/.test(flat)) return 'Shell command is blocked (curl | sh).';
  if (/\bwget\b[\s\S]*?\|\s*(?:sh|bash|zsh)\b/.test(flat)) return 'Shell command is blocked (wget | sh).';
  for (const marker of SECRET_MARKERS) {
    if (flat.includes(marker)) return `Shell command is blocked (${marker}).`;
  }
  if (commandHasRmRfRoot(flat)) return 'Shell command is blocked (rm -rf /).';
  const escaped = findPathEscape(flat, workspaceRootReal);
  if (escaped !== null) return escaped;
  return null;
}

function findDestructive(command: string): string | null {
  const flat = unquoteShell(command);
  if (commandHasRmRf(flat)) return 'Potentially destructive command requires approval: rm -rf.';
  if (/(?:^|[\n;&|`(&])\s*git\s+reset\b[^|&;\n]*--hard\b/.test(flat)) {
    return 'Potentially destructive command requires approval: git reset --hard.';
  }
  if (containsGitCleanFd(flat)) return 'Potentially destructive command requires approval: git clean -fd.';
  if (containsGitPushForce(flat)) return 'Potentially destructive command requires approval: git push --force.';
  return null;
}

function commandHasRmRfRoot(command: string): boolean {
  if (
    /(?:^|[\s\n;&|`(&])rm\s+-[A-Za-z]*r[A-Za-z]*f[A-Za-z]*\s+\/(?:\s|$|[\n;&|)])/.test(command) ||
    /(?:^|[\s\n;&|`(&])rm\s+-[A-Za-z]*f[A-Za-z]*r[A-Za-z]*\s+\/(?:\s|$|[\n;&|)])/.test(command)
  ) {
    return true;
  }
  return splitShellSegments(command).some((segment) => {
    const invocation = parseRm(segment);
    return invocation !== null && invocation.recursive && invocation.force && invocation.targets.some(isFilesystemRootTarget);
  });
}

function commandHasRmRf(command: string): boolean {
  return splitShellSegments(command).some((segment) => {
    const invocation = parseRm(segment);
    return invocation !== null && invocation.recursive && invocation.force;
  });
}

function parseRm(segment: string): { recursive: boolean; force: boolean; targets: string[] } | null {
  const tokens = commandTokens(segment);
  if (tokens[0] !== 'rm') return null;
  let recursive = false;
  let force = false;
  const targets: string[] = [];
  let flags = true;
  for (const token of tokens.slice(1)) {
    if (flags && token === '--') {
      flags = false;
      continue;
    }
    if (flags && token.startsWith('-') && token !== '-') {
      if (token === '--recursive' || token === '-r' || token === '-R') recursive = true;
      else if (token === '--force' || token === '-f') force = true;
      else if (!token.startsWith('--')) {
        if (/[rR]/.test(token)) recursive = true;
        if (token.includes('f')) force = true;
      }
      continue;
    }
    flags = false;
    targets.push(token);
  }
  return { recursive, force, targets };
}

function isFilesystemRootTarget(target: string): boolean {
  if (target === '/*' || target === '/**') return true;
  if (!target.startsWith('/')) return false;
  return path.posix.normalize(target) === '/';
}

function containsGitCleanFd(command: string): boolean {
  const pattern = /(?:^|[\n;&|`(&])\s*git\s+clean\b([^|&;\n]*)/g;
  for (const match of command.matchAll(pattern)) {
    const tokens = (match[1] ?? '').trim().split(/\s+/).filter((token) => token.length > 0);
    let force = false;
    let directories = false;
    for (const token of tokens) {
      if (token === '--force') force = true;
      if (token === '-d' || token === '--directories') directories = true;
      if (/^-[A-Za-z]+$/.test(token)) {
        if (token.includes('f')) force = true;
        if (token.includes('d')) directories = true;
      }
    }
    if (force && directories) return true;
  }
  return false;
}

function containsGitPushForce(command: string): boolean {
  const pattern = /(?:^|[\n;&|`(&])\s*git\s+push\b([^|&;\n]*)/g;
  for (const match of command.matchAll(pattern)) {
    const tokens = (match[1] ?? '').trim().split(/\s+/).filter((token) => token.length > 0);
    for (const token of tokens) {
      if (token === '--force' || token === '-f') return true;
      if (/^-[A-Za-z]*f[A-Za-z]*$/.test(token)) return true;
    }
  }
  return false;
}

function findPathEscape(command: string, workspaceRootReal: string): string | null {
  const tokens = command.split(/[\s;|&<>]+/).filter((token) => token.length > 0);
  for (const token of tokens) {
    const equalsAt = token.indexOf('=');
    const candidates = equalsAt === -1 ? [token] : [token, token.slice(equalsAt + 1)];
    for (const candidate of candidates) {
      if (candidate.length === 0) continue;
      if (candidate.startsWith('~')) {
        return `Shell command references a path outside the workspace (${candidate}).`;
      }
      if (candidate.startsWith('/')) {
        const resolved = path.resolve(candidate);
        if (!isInsideRoot(workspaceRootReal, resolved)) {
          return `Shell command references a path outside the workspace (${candidate}).`;
        }
      }
      if (isRelativeEscape(candidate)) {
        const resolved = path.resolve(workspaceRootReal, candidate);
        if (!isInsideRoot(workspaceRootReal, resolved)) {
          return `Shell command escapes the workspace (${candidate}).`;
        }
      }
    }
  }
  return null;
}

function isRelativeEscape(token: string): boolean {
  return token === '..' || token.startsWith('../') || token.includes('/../') || token.endsWith('/..');
}

function hasCommandWord(command: string, word: string): boolean {
  const pattern = new RegExp(`(?:^|[\\n;&|\`(&])\\s*${word}(?:\\s|$)`);
  return pattern.test(command);
}

function isReadonlyCommand(segment: string): boolean {
  if (segment.includes('$(') || segment.includes('`') || segment.includes('<(')) return false;
  const line = commandTokens(segment).join(' ');
  if (line.length === 0) return true;
  if (READONLY_PREFIXES.some((pattern) => pattern.test(line))) return true;
  return isTscNoEmit(line);
}

function isTscNoEmit(line: string): boolean {
  const tokens = line.split(/\s+/);
  return tokens[0] === 'tsc' && tokens.includes('--noEmit');
}

function commandTokens(segment: string): string[] {
  const tokens = tokenize(segment);
  let index = 0;
  while (index < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[index] ?? '')) {
    index += 1;
  }
  if (tokens[index] === 'command') index += 1;
  return tokens.slice(index);
}

function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote: "'" | '"' | '`' | null = null;
  for (let index = 0; index < command.length; index += 1) {
    const ch = command[index] ?? '';
    if (quote !== null) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      current += ch;
      continue;
    }
    const next = command[index + 1];
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      segments.push(current);
      current = '';
      index += 1;
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '|') {
      segments.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  segments.push(current);
  return segments.map((segment) => segment.trim()).filter((segment) => segment.length > 0);
}

function tokenize(segment: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: "'" | '"' | null = null;
  for (const ch of segment) {
    if (quote !== null) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

function unquoteShell(command: string): string {
  let out = '';
  let quote: "'" | '"' | null = null;
  for (const ch of command) {
    if (quote !== null) {
      if (ch === quote) quote = null;
      else out += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += ' ';
      continue;
    }
    out += ch;
  }
  return out;
}
