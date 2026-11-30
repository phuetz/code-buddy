import { isPathWithinRoot } from '../utils/path-containment.js';
import archiver from 'archiver';
import { createWriteStream, promises as fs } from 'node:fs';
import path from 'node:path';

export type Studio2Result<T> = { ok: true; data: T } | { ok: false; error: string };

export function ok<T>(data: T): Studio2Result<T> {
  return { ok: true, data };
}

export function fail<T>(error: string): Studio2Result<T> {
  return { ok: false, error };
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function safeResolve(root: string, relPath = '.'): string | null {
  if (!root || root.includes('\0') || relPath.includes('\0')) return null;
  const normalizedRoot = path.isAbsolute(root) ? root : `${process.cwd()}${path.sep}${root}`;
  const rawTarget = path.isAbsolute(relPath) ? relPath : `${normalizedRoot}${path.sep}${relPath || '.'}`;
  if (!isPathWithinRoot(root, rawTarget)) return null;
  return rawTarget.split(process.platform === 'win32' ? /[\\/]+/ : path.sep).includes('..') ? rawTarget : path.resolve(rawTarget);
}

export function isInside(root: string, target: string): boolean {
  return isPathWithinRoot(root, target);
}

export async function zipDirectory(sourceDir: string, outputZip: string): Promise<void> {
  await fs.mkdir(path.dirname(outputZip), { recursive: true });
  await new Promise<void>((resolve, reject) => {
    const output = createWriteStream(outputZip);
    const archive = archiver('zip', { zlib: { level: 9 } });
    output.on('close', resolve);
    output.on('error', reject);
    archive.on('error', reject);
    archive.pipe(output);
    archive.directory(sourceDir, false);
    archive.finalize().catch(reject);
  });
}
