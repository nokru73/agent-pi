import { lstat, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

export type WorkspacePathMode = 'read' | 'write' | 'delete';

export interface AssertWorkspacePathOptions {
  allowSensitiveFiles?: boolean;
}

export interface WorkspacePath {
  absolutePath: string;
  relativePath: string;
}

const SENSITIVE_ENV_ALLOW = new Set(['.env.example', '.env.sample', '.env.template']);

export class WorkspaceJailError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkspaceJailError';
  }
}

/**
 * True when `candidateReal` is `rootReal` or a path strictly inside it.
 * Both arguments must already be absolute; callers pass canonical real paths.
 */
export function isInsideRoot(rootReal: string, candidateReal: string): boolean {
  const rel = path.relative(rootReal, candidateReal);
  if (rel === '') return true;
  if (path.isAbsolute(rel)) return false;
  return !rel.split(path.sep).some((segment) => segment === '..');
}

export async function resolveWorkspaceRoot(requestedRoot: string, allowedRootOverride?: string): Promise<string> {
  if (requestedRoot.trim() === '') {
    throw new WorkspaceJailError('Workspace root is empty.');
  }
  if (requestedRoot.includes('\0')) {
    throw new WorkspaceJailError('Workspace root contains a null byte.');
  }

  const requestedReal = await canonicalizeDirectory(requestedRoot, 'Workspace root');
  if (requestedReal === path.parse(requestedReal).root) {
    throw new WorkspaceJailError('Refusing filesystem root as workspace.');
  }

  const allowedRoot = allowedRootOverride ?? process.env.AGENT_PI_WORKSPACE_ROOT;
  if (allowedRoot !== undefined && allowedRoot.trim() !== '') {
    if (allowedRoot.includes('\0')) {
      throw new WorkspaceJailError('Allowed workspace root contains a null byte.');
    }
    let allowedReal: string;
    try {
      allowedReal = await canonicalizeDirectory(allowedRoot, 'Allowed workspace root');
    } catch (error) {
      if (error instanceof WorkspaceJailError) throw error;
      throw new WorkspaceJailError(`Allowed workspace root is not accessible: ${allowedRoot}`);
    }
    if (!isInsideRoot(allowedReal, requestedReal)) {
      throw new WorkspaceJailError(`Workspace root is outside the allowed root: ${requestedReal}`);
    }
  }

  return requestedReal;
}

export async function assertWorkspacePath(
  workspaceRootReal: string,
  userPath: string,
  mode: WorkspacePathMode,
  options?: AssertWorkspacePathOptions,
): Promise<WorkspacePath> {
  if (userPath.length === 0) {
    throw new WorkspaceJailError('Path is empty.');
  }
  if (userPath.includes('\0')) {
    throw new WorkspaceJailError('Path contains a null byte.');
  }

  const lexical = path.resolve(workspaceRootReal, userPath);
  if (!isInsideRoot(workspaceRootReal, lexical)) {
    throw new WorkspaceJailError(`Path escapes the workspace: ${userPath}`);
  }

  const relativeLexical = toRelative(workspaceRootReal, lexical);
  const segments = relativeLexical === '' ? [] : relativeLexical.split('/');

  let sawSymlink = false;
  let missingAt = -1;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (segment === undefined || segment.length === 0) continue;
    const cursor = path.join(workspaceRootReal, ...segments.slice(0, index + 1));
    try {
      const info = await lstat(cursor);
      if (info.isSymbolicLink()) {
        sawSymlink = true;
        if (mode === 'write' || mode === 'delete') {
          throw new WorkspaceJailError(`Refusing to ${mode} through a symlink: ${userPath}`);
        }
      }
    } catch (error) {
      if (error instanceof WorkspaceJailError) throw error;
      if (isEnoent(error)) {
        missingAt = index;
        break;
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new WorkspaceJailError(`Path is not accessible: ${userPath} (${message})`);
    }
  }

  if (missingAt !== -1) {
    if (sawSymlink) {
      throw new WorkspaceJailError(`Refusing to ${mode} through a symlink: ${userPath}`);
    }
    const ancestor =
      missingAt === 0 ? workspaceRootReal : path.join(workspaceRootReal, ...segments.slice(0, missingAt));
    const ancestorReal = await realpathOrThrow(ancestor, userPath);
    if (!isInsideRoot(workspaceRootReal, ancestorReal)) {
      throw new WorkspaceJailError(`Path escapes the workspace: ${userPath}`);
    }
    const remainder = segments.slice(missingAt);
    const absolutePath = path.resolve(ancestorReal, ...remainder);
    if (!isInsideRoot(workspaceRootReal, absolutePath)) {
      throw new WorkspaceJailError(`Path escapes the workspace: ${userPath}`);
    }
    return finish(workspaceRootReal, absolutePath, lexical, mode, options);
  }

  const realTarget = await realpathOrThrow(lexical, userPath);
  if (!isInsideRoot(workspaceRootReal, realTarget)) {
    throw new WorkspaceJailError(`Path escapes the workspace: ${userPath}`);
  }
  return finish(workspaceRootReal, realTarget, lexical, mode, options);
}

function finish(
  workspaceRootReal: string,
  absolutePath: string,
  lexicalPath: string,
  mode: WorkspacePathMode,
  options: AssertWorkspacePathOptions | undefined,
): WorkspacePath {
  const relativePath = toRelative(workspaceRootReal, absolutePath);
  const lexicalRelative = toRelative(workspaceRootReal, lexicalPath);
  if (options?.allowSensitiveFiles !== true) {
    if (isSensitiveRelativePath(relativePath) || isSensitiveRelativePath(lexicalRelative)) {
      const display = relativePath || lexicalRelative;
      throw new WorkspaceJailError(`Refusing to access sensitive file: ${display}`);
    }
  }
  if (mode === 'delete' && (isWorkspaceRootRelative(relativePath) || isWorkspaceRootRelative(lexicalRelative))) {
    throw new WorkspaceJailError('Refusing to delete the workspace root.');
  }
  if (mode === 'delete' && (isGitMetadata(relativePath) || isGitMetadata(lexicalRelative))) {
    throw new WorkspaceJailError('Refusing to delete .git.');
  }
  return { absolutePath, relativePath };
}

function isWorkspaceRootRelative(relativePath: string): boolean {
  return relativePath === '' || relativePath === '.';
}

function isGitMetadata(relativePath: string): boolean {
  return relativePath.split('/').includes('.git');
}

function isSensitiveRelativePath(relativePath: string): boolean {
  if (relativePath.length === 0) return false;
  const normalized = relativePath.split(path.sep).join('/');
  if (hasGitSensitivePath(normalized)) return true;
  const base = path.posix.basename(normalized);
  if (base === '.env') return true;
  if (base.startsWith('.env.') && !SENSITIVE_ENV_ALLOW.has(base)) return true;
  if (base.endsWith('.pem') || base.endsWith('.key') || base.endsWith('.p12') || base.endsWith('.pfx')) return true;
  if (base.startsWith('id_rsa') || base.startsWith('id_ed25519')) return true;
  return false;
}

function hasGitSensitivePath(normalized: string): boolean {
  const markers = ['.git/config', '.git/credentials', '.git/hooks'];
  return markers.some(
    (marker) =>
      normalized === marker ||
      normalized.startsWith(`${marker}/`) ||
      normalized.endsWith(`/${marker}`) ||
      normalized.includes(`/${marker}/`),
  );
}

function toRelative(workspaceRootReal: string, absolutePath: string): string {
  const rel = path.relative(workspaceRootReal, absolutePath);
  if (rel === '') return '';
  return rel.split(path.sep).join('/');
}

async function canonicalizeDirectory(candidate: string, label: string): Promise<string> {
  let resolved: string;
  try {
    resolved = await realpath(candidate);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new WorkspaceJailError(`${label} is not accessible: ${candidate} (${message})`);
  }
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(resolved);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new WorkspaceJailError(`${label} is not accessible: ${candidate} (${message})`);
  }
  if (!info.isDirectory()) {
    throw new WorkspaceJailError(`${label} is not a directory: ${candidate}`);
  }
  return resolved;
}

async function realpathOrThrow(candidate: string, userPath: string): Promise<string> {
  try {
    return await realpath(candidate);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new WorkspaceJailError(`Path is not accessible: ${userPath} (${message})`);
  }
}

function isEnoent(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}
