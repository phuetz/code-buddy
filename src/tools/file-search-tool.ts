import { resolveProjectToolPath } from './project-tool-path.js';
import { ToolPreview, cleanPreviewValue, maskKeyLines, previewPrefix } from './tool-preview.js';
import * as fs from 'fs/promises';
import * as path from 'path';
import type { ToolResult } from '../types/index.js';
import { workspaceFileRefusal } from '../security/workspace-file-policy.js';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Launch-folder default: session cwd if the registry passed one, else process.cwd(). */
export function defaultFileSearchCwd(cwd?: string): string {
  const given = typeof cwd === 'string' && cwd.trim() ? cwd : '';
  return path.resolve(given || process.cwd());
}

/**
 * Resolve the search root. Omitted / "" / "." → the launch folder.
 * Relative paths resolve against that folder. Never walks up to a git toplevel.
 */
export async function resolveFileSearchRoot(raw: unknown, cwd?: string): Promise<string> {
  const base = defaultFileSearchCwd(cwd);
  const given = typeof raw === 'string' && raw.trim() ? raw.trim() : '';
  const resolved = resolveProjectToolPath(given || '.', cwd === undefined ? undefined : base);
  const real = await fs.realpath(resolved);
  const systemRoot = process.platform === 'win32'
    ? /^[a-z]:\\windows(?:\\|$)/i.test(real)
    : /^\/(?:private\/etc|etc|dev|proc|sys|run)(?:\/|$)/.test(real);
  if (real === path.parse(real).root || systemRoot) {
    throw new Error('Refusing unsafe search root');
  }
  if (!(await fs.lstat(resolved)).isDirectory()) {
    throw new Error('root is not a directory');
  }
  return resolved;
}

function binary(buf: Buffer): boolean {
  return buf.subarray(0, 8000).includes(0);
}

async function walk(
  dir: string,
  root: string,
  regex: RegExp,
  max: number,
  preview: ToolPreview,
  out: Array<{ file: string; line: number; excerpt: string }>,
): Promise<void> {
  if (out.length > max) return;
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    if (out.length > max) return;
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (workspaceFileRefusal(full, 'read', root)) continue;
    if (entry.isDirectory()) await walk(full, root, regex, max, preview, out);
    else if (entry.isFile()) {
      const buf = await fs.readFile(full);
      if (binary(buf)) continue;
      const lines = buf.toString('utf8').split(/\r?\n/);
      const masked = maskKeyLines(lines);
      for (let i = 0; i < lines.length && out.length <= max; i++) {
        const line = masked[i]!;
        regex.lastIndex = 0;
        if (regex.test(line)) {
          const safe = line.length > 65536 ? '[Long line omitted; use view_file]' : cleanPreviewValue(line);
          if (out.length < max) {
            const location = `${path.relative(root, full)}:${i + 1}: `;
            preview.add(location + previewPrefix(safe, 513));
          }
          out.push({ file: cleanPreviewValue(path.relative(root, full)), line: i + 1, excerpt: previewPrefix(safe, 240) });
        }
      }
    }
  }
}

export class FileSearchTool {
  readonly name = 'file_search';
  readonly description =
    'Search a regex pattern in text files under a root, ignoring node_modules, .git and binary files. Defaults to the current working directory (the folder the process was launched from).';

  async execute(
    input: unknown,
    context?: { cwd?: string },
  ): Promise<ToolResult> {
    try {
      if (!isRecord(input)) return { success: false, error: 'Input must be an object' };
      const root = await resolveFileSearchRoot(input.root, context?.cwd);
      const pattern = String(input.pattern ?? '');
      if (!pattern) return { success: false, error: 'pattern is required' };
      const regex = new RegExp(pattern, typeof input.flags === 'string' ? input.flags : '');
      const maxResults = Math.min(Math.max(Math.floor(Number(input.maxResults)) || 50, 1), 500);
      const matches: Array<{ file: string; line: number; excerpt: string }> = [];
      const preview = new ToolPreview();
      await walk(root, root, regex, maxResults, preview, matches);
      const limited = matches.length > maxResults;
      if (limited) matches.pop();
      const output = preview.render(
        `Found ${matches.length} match(es)`,
        'Narrow root or pattern, or use view_file at the listed line. The preview has its own cap independent of maxResults.',
        limited,
      );
      return { success: true, output, data: { root: cleanPreviewValue(root), pattern: cleanPreviewValue(pattern), matches } };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
}

export const FILE_SEARCH_TOOL_DEFINITION = {
  type: 'function' as const,
  function: {
    name: 'file_search',
    description:
      'Regex search in files under a bounded root. If root is omitted, searches process.cwd() (the launch folder), not the git toplevel.',
    parameters: {
      type: 'object',
      properties: {
        root: {
          type: 'string',
          description:
            'Directory to search. Optional; defaults to the current working directory (the folder the process was launched from). Relative paths resolve against that folder.',
        },
        pattern: { type: 'string' },
        flags: { type: 'string' },
        maxResults: { type: 'number' },
      },
      required: ['pattern'],
    },
  },
};
