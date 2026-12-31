import { ToolPreview, cleanPreviewValue } from './tool-preview.js';
import { validRange } from 'semver';
import * as fs from 'fs/promises';
import * as path from 'path';
import type { ToolResult } from '../types/index.js';
import { assertWorkspaceFile } from '../security/workspace-file-policy.js';

export interface DepInspectData {
  root: string;
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
  scripts: Record<string, string>;
  engines: Record<string, string>;
  totalDependencies: number;
  lockfile?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// A bare credential field is ambiguous even when semver accepts its value.
const credential = /^(?:password|passwd|secret|token|api[_-]?key|private[_-]?key|credential|authorization|bearer|key)$/i;
function publicSpec(name: string, value: string): boolean {
  if (credential.test(name) || !/^(?:@[\w.-]+\/)?[\w.-]+$/.test(name) || /^\s*\d+\s*$/.test(value)) return false;
  if (validRange(value) !== null || /^(?:latest|next|beta|canary)$/.test(value)) return true;
  if (/^(?:(?:file|link):\S+|github:[\w.-]+\/[\w.-]+(?:#\S+)?|(?:git\+)?https?:\/\/\S+)$/.test(value)) return true;
  if (value.startsWith('workspace:')) return /^(?:\^|~)$/.test(value.slice(10)) || validRange(value.slice(10)) !== null;
  const alias = /^npm:(?:@[\w.-]+\/)?[\w.-]+@(.+)$/.exec(value);
  return !!alias && validRange(alias[1]!) !== null;
}

function publicCommand(name: string, value: string): boolean {
  if (credential.test(name.split(':').at(-1)!)) return false;
  return /^(?:npm|npx|pnpm|yarn|bun|node|tsx|tsc|vite|vitest|jest|eslint|prettier|style-dictionary|echo|cross-env|turbo|next|webpack|rollup|sh|bash)(?:\s|$)/.test(value)
    || /^\.\.?\/[\w./-]+(?:\s|$)/.test(value);
}

function stringRecord(value: unknown, scripts = false): Record<string, string> {
  if (!isRecord(value)) return {};
  const entries: [string, string][] = [];
  const names = new Set<string>();
  for (const [name, raw] of Object.entries(value)) {
    if (typeof raw !== 'string') continue;
    const label = ToolPreview.packageLabel(name, scripts);
    if (names.has(label)) throw new Error('Duplicate field after redaction');
    names.add(label);
    const ambiguous = ToolPreview.sensitiveColumn(name) &&
      !(scripts ? publicCommand(name, raw) : publicSpec(name, raw));
    const filtered = ambiguous ? '[REDACTED]' : cleanPreviewValue(raw);
    entries.push([label, filtered]);
  }
  return Object.fromEntries(entries);
}

async function assertRoot(root: string): Promise<string> {
  if (!path.isAbsolute(root)) throw new Error('root must be an absolute path');
  const resolved = path.resolve(root);
  if ([path.parse(resolved).root, '/etc', '/dev', '/proc', '/sys', '/run'].includes(resolved)) throw new Error(`Refusing unsafe root: ${resolved}`);
  const stat = await fs.lstat(resolved);
  if (!stat.isDirectory()) throw new Error(`root is not a directory: ${resolved}`);
  return resolved;
}

async function firstExisting(root: string, names: string[]): Promise<string | undefined> {
  for (const name of names) {
    try {
      await fs.access(path.join(root, name));
      return name;
    } catch {
      // continue
    }
  }
  return undefined;
}

export class DepInspectTool {
  readonly name = 'dep_inspect';
  readonly description = 'Inspect package.json dependencies, scripts, engines, and local lockfile presence without network access.';

  async execute(input: unknown): Promise<ToolResult> {
    try {
      if (!isRecord(input)) return { success: false, error: 'Input must be an object' };
      if (typeof input.root !== 'string' || input.root.trim() === '') return { success: false, error: 'root must be a non-empty absolute path' };
      const root = await assertRoot(input.root);
      const packagePath = path.join(root, 'package.json');
      assertWorkspaceFile(packagePath, 'read', root);
      const pkg = JSON.parse(await fs.readFile(packagePath, 'utf8')) as Record<string, unknown>;
      const dependencies = stringRecord(pkg.dependencies);
      const devDependencies = stringRecord(pkg.devDependencies);
      const scripts = stringRecord(pkg.scripts, true);
      const engines = stringRecord(pkg.engines);
      const data: DepInspectData = {
        root: cleanPreviewValue(root),
        dependencies,
        devDependencies,
        scripts,
        engines,
        totalDependencies: Object.keys(dependencies).length + Object.keys(devDependencies).length,
        lockfile: await firstExisting(root, ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock']),
      };
      const preview = new ToolPreview();
      if (data.lockfile) preview.add(`Lockfile: ${data.lockfile}`);
      for (const [section, entries] of Object.entries({ engines, dependencies, devDependencies, scripts })) {
        for (const [name, value] of Object.entries(entries)) preview.addPackageEntry(section, name, value);
      }
      const output = preview.render(
        `Found ${data.totalDependencies} dependencies and ${Object.keys(scripts).length} scripts`,
        'Use json_query on package.json for a specific key or view_file for more lines.',
      );
      return { success: true, output, data };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
}

export const DEP_INSPECT_TOOL_DEFINITION = {
  type: 'function' as const,
  function: {
    name: 'dep_inspect',
    description: 'Inspect package.json dependencies, scripts, engines, and lockfile presence with no network access.',
    parameters: { type: 'object', properties: { root: { type: 'string', description: 'Project directory in the active workspace, e.g. "."' } }, required: ['root'] },
  },
};
