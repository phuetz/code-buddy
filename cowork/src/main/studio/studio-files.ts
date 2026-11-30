import { isPathWithinRoot, resolvePhysicalPath } from '../utils/path-containment.js';
import { promises as fs } from 'node:fs';
import path from 'node:path';

export interface StudioFileResult<T> {
  ok: boolean;
  data?: T;
  error?: string;
}

export interface StudioTreeNode {
  name: string;
  path: string;
  type: 'file' | 'directory';
  children?: StudioTreeNode[];
}

export interface StudioFileDeps {
  isTrustedWorkspace?: (root: string) => boolean | Promise<boolean>;
}

async function trustedRoot(root: string, deps: StudioFileDeps): Promise<string> {
  if (typeof root !== 'string' || !root || root.includes('\0')) throw new Error('Invalid workspace');
  const real = await fs.realpath(root);
  if (!deps.isTrustedWorkspace || !await deps.isTrustedWorkspace(real)) throw new Error('Project is outside trusted workspaces');
  if (!(await fs.stat(real)).isDirectory()) throw new Error('Invalid workspace directory');
  return real;
}

const IGNORED_NAMES = new Set(['node_modules', '.git', 'dist', 'build', '.next']);

function fail<T>(error: string): StudioFileResult<T> {
  return { ok: false, error };
}

function ok<T>(data: T): StudioFileResult<T> {
  return { ok: true, data };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function safeJoin(root: string, relPath: string): string | null {
  if (typeof root !== 'string' || !root || typeof relPath !== 'string' || relPath.includes('\0')) return null;
  if (path.isAbsolute(relPath)) return null;
  const normalizedRoot = path.isAbsolute(root) ? root : `${process.cwd()}${path.sep}${root}`;
  const rawTarget = `${normalizedRoot}${path.sep}${relPath || '.'}`;
  if (!isPathWithinRoot(root, rawTarget)) return null;
  return rawTarget.split(process.platform === 'win32' ? /[\\/]+/ : path.sep).includes('..') ? rawTarget : path.resolve(rawTarget);
}

function toPosix(value: string): string {
  return value.split(process.platform === 'win32' ? /[\\/]+/ : path.sep).join('/');
}

async function buildTree(root: string, absoluteDir: string, relDir = ''): Promise<StudioTreeNode[]> {
  const entries = await fs.readdir(absoluteDir, { withFileTypes: true });
  const nodes: StudioTreeNode[] = [];
  for (const entry of entries) {
    if (IGNORED_NAMES.has(entry.name)) continue;
    const relPath = toPosix(path.join(relDir, entry.name));
    const absolutePath = safeJoin(root, relPath);
    if (!absolutePath) continue;
    if (entry.isDirectory()) {
      nodes.push({ name: entry.name, path: relPath, type: 'directory', children: await buildTree(root, absolutePath, relPath) });
    } else if (entry.isFile()) {
      nodes.push({ name: entry.name, path: relPath, type: 'file' });
    }
  }
  return nodes.sort((a, b) => Number(b.type === 'directory') - Number(a.type === 'directory') || a.name.localeCompare(b.name));
}

export async function readProjectFile(root: string, relPath: string, deps: StudioFileDeps = {}): Promise<StudioFileResult<string>> {
  try {
    root = await trustedRoot(root, deps);
    const target = safeJoin(root, relPath);
    if (!target) return fail('Invalid path');
    return ok(await fs.readFile(target, 'utf8'));
  } catch (error) {
    return fail(errorMessage(error));
  }
}

export async function writeProjectFile(root: string, relPath: string, content: string, deps: StudioFileDeps = {}): Promise<StudioFileResult<{ path: string }>> {
  try {
    root = await trustedRoot(root, deps);
    const target = safeJoin(root, relPath);
    if (!target) return fail('Invalid path');
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, content, 'utf8');
    return ok({ path: relPath });
  } catch (error) {
    return fail(errorMessage(error));
  }
}

export async function listProjectTree(root: string, deps: StudioFileDeps = {}): Promise<StudioFileResult<StudioTreeNode[]>> {
  try {
    root = await trustedRoot(root, deps);
    const target = safeJoin(root, '.');
    if (!target) return fail('Invalid root');
    return ok(await buildTree(target, target));
  } catch (error) {
    return fail(errorMessage(error));
  }
}

export async function createFile(root: string, relPath: string, deps: StudioFileDeps = {}): Promise<StudioFileResult<{ path: string }>> {
  try {
    root = await trustedRoot(root, deps);
    const target = safeJoin(root, relPath);
    if (!target) return fail('Invalid path');
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, '', { flag: 'wx' });
    return ok({ path: relPath });
  } catch (error) {
    return fail(errorMessage(error));
  }
}

export async function renameEntry(root: string, from: string, to: string, deps: StudioFileDeps = {}): Promise<StudioFileResult<{ from: string; to: string }>> {
  try {
    root = await trustedRoot(root, deps);
    const source = safeJoin(root, from);
    const target = safeJoin(root, to);
    if (!source || !target) return fail('Invalid path');
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.rename(source, target);
    return ok({ from, to });
  } catch (error) {
    return fail(errorMessage(error));
  }
}

export async function deleteEntry(root: string, relPath: string, deps: StudioFileDeps = {}): Promise<StudioFileResult<{ path: string }>> {
  try {
    root = await trustedRoot(root, deps);
    const target = safeJoin(root, relPath);
    if (!target || resolvePhysicalPath(target) === resolvePhysicalPath(root)) return fail('Invalid path');
    await fs.rm(target, { recursive: true, force: true });
    return ok({ path: relPath });
  } catch (error) {
    return fail(errorMessage(error));
  }
}
