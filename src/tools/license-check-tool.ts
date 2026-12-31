import { ToolPreview, cleanPreviewValue } from './tool-preview.js';
import { assertWorkspaceFile } from '../security/workspace-file-policy.js';
import * as fs from 'fs/promises';
import * as path from 'path';
import type { ToolResult } from '../types/index.js';
function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }
async function safeRoot(root: string): Promise<string> { if (!path.isAbsolute(root)) throw new Error('root must be absolute'); const resolved = path.resolve(root); if (!(await fs.lstat(resolved)).isDirectory()) throw new Error('root is not a directory'); return resolved; }
const NON_PERMISSIVE = [/\b(?:A?GPL|LGPL|SSPL)(?:v\d+)?\b/i, /\b(?:BUSL|Commons Clause|UNLICENSED|MPL|EUPL|CC-BY-NC)\b/i];
// A familiar directory name alone does not establish that it contains no
// packages. Keep links, unreadable trees and ambiguous manifests incomplete.
async function cacheOnly(dir: string, root: string): Promise<boolean> {
  const pending = [dir];
  try {
    while (pending.length) {
      const current = pending.pop()!;
      assertWorkspaceFile(current, 'read', root);
      for (const entry of await fs.readdir(current, { withFileTypes: true })) {
        const child = path.join(current, entry.name);
        if (entry.isDirectory()) pending.push(child);
        else if (!entry.isFile()) return false;
        else if (entry.name.toLowerCase() === 'package.json') {
          // Vite marks generated chunks as ES modules.
          if (current !== path.join(dir, 'deps') || path.basename(dir) !== '.vite') return false;
          assertWorkspaceFile(child, 'read', root);
          const meta: unknown = JSON.parse(await fs.readFile(child, 'utf8'));
          if (!isRecord(meta) || meta.type !== 'module' || Object.keys(meta).length !== 1) return false;
        }
      }
    }
    return true;
  } catch { return false; }
}

async function launcherOnly(dir: string, root: string): Promise<boolean> {
  const pending = [dir];
  try {
    const realRoot = await fs.realpath(root);
    while (pending.length) {
      const current = pending.pop()!;
      assertWorkspaceFile(current, 'read', root);
      for (const entry of await fs.readdir(current, { withFileTypes: true })) {
        const child = path.join(current, entry.name);
        if (entry.name.toLowerCase() === 'package.json') return false;
        if (entry.isDirectory()) {
          pending.push(child);
        } else if (entry.isSymbolicLink()) {
          // Check the first hop too. realpath alone erases intermediate links.
          const direct = path.resolve(current, await fs.readlink(child));
          if (path.basename(direct).toLowerCase() === 'package.json' || !(await fs.lstat(direct)).isFile()) return false;
          const target = await fs.realpath(child);
          if (path.basename(target).toLowerCase() === 'package.json') return false;
          const relative = path.relative(realRoot, target);
          if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) ||
              !(await fs.stat(child)).isFile()) return false;
        } else if (!entry.isFile()) {
          return false;
        }
      }
    }
    return true;
  } catch { return false; }
}

async function packages(root: string) {
  const deps: Array<{ name: string; version: string; license: string }> = [];
  const visited = new Set<string>();
  let skipped = 0;
  let unknown = 0;

  async function visit(dir: string, kind: 'modules' | 'store' | 'scope' | 'package'): Promise<void> {
    try {
      assertWorkspaceFile(dir, 'read', root);
      const real = await fs.realpath(dir);
      const key = `${kind}:${real}`;
      if (visited.has(key)) return;
      visited.add(key);
      if (kind === 'package') {
        try {
          const file = path.join(dir, 'package.json');
          assertWorkspaceFile(file, 'read', root);
          if (!(await fs.lstat(file)).isFile()) throw new Error('Expected regular manifest');
          const pkg: unknown = JSON.parse(await fs.readFile(file, 'utf8'));
          if (!isRecord(pkg) || typeof pkg.name !== 'string' || !pkg.name) throw new Error('Invalid manifest');
          const license = isRecord(pkg.license) ? pkg.license.type : pkg.license;
          const legacy = Array.isArray(pkg.licenses) ? pkg.licenses.map(item => isRecord(item) ? item.type : item) : [];
          const label = typeof license === 'string' && license.trim() ? license.trim()
            : legacy.length && legacy.every(item => typeof item === 'string' && item.trim()) ? legacy.join(' OR ') : 'UNKNOWN';
          if (label === 'UNKNOWN') unknown++;
          deps.push({ name: pkg.name, version: typeof pkg.version === 'string' ? pkg.version : '0.0.0', license: label });
        } catch { skipped++; }
        const nested = path.join(dir, 'node_modules');
        try { await fs.lstat(nested); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
          throw error;
        }
        await visit(nested, 'modules');
        return;
      }
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const child = path.join(dir, entry.name);
        if (kind === 'modules' && ['.pnpm', '.bun'].includes(entry.name)) {
          await visit(child, 'store');
        } else if (kind === 'modules' && ['.vite', '.vitest', '.turbo', '.cache'].includes(entry.name)) {
          if (!entry.isDirectory() || !await cacheOnly(child, root)) skipped++;
        } else if (kind === 'modules' && entry.name === '.bin') {
          if (!entry.isDirectory() || !await launcherOnly(child, root)) skipped++;
        } else if (entry.name.startsWith('.')) {
          skipped++;
        } else if (kind === 'store') {
          await visit(entry.name === 'node_modules' ? child : path.join(child, 'node_modules'), 'modules');
        } else {
          await visit(child, kind === 'modules' && entry.name.startsWith('@') ? 'scope' : 'package');
        }
      }
    } catch { skipped++; }
  }

  await visit(path.join(root, 'node_modules'), 'modules');
  return { deps, skipped, unknown };
}

export class LicenseCheckTool {
  readonly name = 'license_check';
  readonly description = 'Read package licenses from node_modules package.json files and report non-permissive licenses without network access.';

  async execute(input: unknown): Promise<ToolResult> {
    try {
      if (!isRecord(input)) return { success: false, error: 'Input must be an object' };
      const root = await safeRoot(String(input.root ?? ''));
      const { deps, skipped, unknown } = await packages(root);
      const incomplete = skipped + unknown > 0;
      const flagged = deps.filter(dep => NON_PERMISSIVE.some(pattern => pattern.test(dep.license)));
      const preview = new ToolPreview();
      const attention = [...flagged, ...deps.filter(dep => dep.license === 'UNKNOWN')];
      for (const dep of attention.length ? attention : deps) preview.add(`${dep.name}@${dep.version}: ${dep.license}`);
      const status = incomplete ? `Incomplete audit (${skipped} skipped, ${unknown} unknown licenses)` : 'Licenses';
      const output = preview.render(`${status}: ${deps.length} package(s), ${flagged.length} non-permissive flagged`,
        'Inspect package.json in the relevant node_modules directory.');
      const success = !incomplete && flagged.length === 0;
      // Classify original licenses before filtering the returned metadata.
      for (const dep of deps) {
        dep.name = cleanPreviewValue(dep.name);
        dep.version = cleanPreviewValue(dep.version);
        dep.license = cleanPreviewValue(dep.license);
      }
      return { success, output, ...(!success ? { error: output } : {}),
        data: { root: cleanPreviewValue(root), total: deps.length, flagged, packages: deps, incomplete, skipped, unknown } };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
}
export const LICENSE_CHECK_TOOL_DEFINITION = { type: 'function' as const, function: { name: 'license_check', description: 'Read-only dependency license check from node_modules.', parameters: { type: 'object', properties: { root: { type: 'string' } }, required: ['root'] } } };
