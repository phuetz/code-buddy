import * as fs from 'fs/promises';
import * as path from 'path';
import { assertWorkspaceFile } from '../security/workspace-file-policy.js';
import type { ToolResult } from '../types/index.js';

interface SbomPackage {
  name: string;
  version: string;
  license: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function addPackage(dir: string, root: string, packages: SbomPackage[]): Promise<void> {
  try {
    const manifest = path.join(dir, 'package.json');
    assertWorkspaceFile(manifest, 'read', root);
    const pkg: unknown = JSON.parse(await fs.readFile(manifest, 'utf8'));
    if (isRecord(pkg) && typeof pkg.name === 'string') {
      packages.push({
        name: pkg.name,
        version: typeof pkg.version === 'string' ? pkg.version : '0.0.0',
        license: typeof pkg.license === 'string' ? pkg.license : 'UNKNOWN',
      });
    }
  } catch {
    // Skip directories without a readable manifest.
  }
}

async function collect(root: string): Promise<SbomPackage[]> {
  const nodeModules = path.join(root, 'node_modules');
  assertWorkspaceFile(nodeModules, 'read', root);
  const entries = await fs.readdir(nodeModules, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') {
      throw new Error(`SBOM requires installed dependencies: ${nodeModules} is missing. Restore the project's dependencies with its package manager, then retry.`);
    }
    if (error.code === 'ENOTDIR') throw new Error(`SBOM dependency path is not a directory: ${nodeModules}`);
    throw error;
  });

  const packages: SbomPackage[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const dir = path.join(nodeModules, entry.name);
    if (entry.name.startsWith('@')) {
      for (const scoped of await fs.readdir(dir, { withFileTypes: true })) {
        if (scoped.isDirectory()) await addPackage(path.join(dir, scoped.name), root, packages);
      }
    } else {
      await addPackage(dir, root, packages);
    }
  }
  return packages.sort((a, b) => a.name.localeCompare(b.name));
}

export class SbomGenerateTool {
  readonly name = 'sbom_generate';
  readonly description = 'Generate a minimal read-only JSON SBOM from installed dependency package metadata.';

  async execute(input: unknown): Promise<ToolResult> {
    try {
      if (!isRecord(input)) return { success: false, error: 'Input must be an object' };
      if (typeof input.root !== 'string' || !path.isAbsolute(input.root)) {
        return { success: false, error: 'root must be absolute' };
      }
      const root = path.resolve(input.root);
      if (!(await fs.lstat(root)).isDirectory()) return { success: false, error: 'root is not a directory' };
      const packages = await collect(root);
      const sbom = { format: 'codebuddy-minimal-sbom', generatedAt: new Date().toISOString(), root, packages };
      return { success: true, output: JSON.stringify(sbom, null, 2), data: sbom };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
}

export const SBOM_GENERATE_TOOL_DEFINITION = {
  type: 'function' as const,
  function: {
    name: 'sbom_generate',
    description: 'Generate a minimal JSON SBOM from installed node_modules package metadata.',
    parameters: { type: 'object', properties: { root: { type: 'string' } }, required: ['root'] },
  },
};
