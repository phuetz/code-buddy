import { ToolPreview, cleanPreviewValue, maskKeyLines } from './tool-preview.js';
import { realpathSync } from 'node:fs';
import { realPathOf, relativeInsideRoot } from '../security/protected-project-paths.js';
import { workspaceFileRefusal } from '../security/workspace-file-policy.js';
import { refuseTrackedSecretExecution } from '../security/tracked-secret-shell.js';
import { projectPackage, runProjectTool } from '../security/project-tool.js';
import * as fs from 'fs/promises';
import * as path from 'path';
import type { ToolResult } from '../types/index.js';

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;

function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }
async function safeRoot(root: string): Promise<string> { if (!path.isAbsolute(root)) throw new Error('root must be an absolute path'); const resolved = path.resolve(root); if (resolved === path.parse(resolved).root || ['/etc', '/dev', '/proc', '/sys', '/run'].includes(resolved)) throw new Error(`Refusing unsafe root: ${resolved}`); if (!(await fs.lstat(resolved)).isDirectory()) throw new Error(`root is not a directory: ${resolved}`); return resolved; }

export class FormatProjectTool {
  readonly name = 'format_project';
  readonly description = 'Run project-local Prettier in --check mode by default, or --write when explicitly requested.';
  async execute(input: unknown): Promise<ToolResult> {
    try {
      if (!isRecord(input)) return { success: false, error: 'Input must be an object' };
      const root = await safeRoot(String(input.root ?? ''));
      const refusal = await refuseTrackedSecretExecution(root);
      if (refusal) return refusal;
      if (!projectPackage(root, 'prettier')) return { success: false, error: 'Prettier not found in node_modules of the project or its repository; no-op.', data: { root: cleanPreviewValue(root), missing: true, files: [] } };
      const write = input.write === true;
      const timeoutMs = Math.min(Math.max(Number(input.timeoutMs) || DEFAULT_TIMEOUT_MS, 1_000), MAX_TIMEOUT_MS);
      const result = await runProjectTool(root, ['npx', 'prettier', write ? '--write' : '--check', '.'], [], { timeout: timeoutMs });
      // Only a second spelling (8.3), not a symlink, needs translating.
      const nativeRoot = realPathOf(root);
      const secondName = nativeRoot !== root && nativeRoot !== realpathSync(root);
      const files: string[] = [];
      const preview = new ToolPreview();
      if (result.error && !result.timedOut) preview.add(result.error);
      const lines = [...maskKeyLines(result.stdout.split(/\r?\n/)), ...maskKeyLines(result.stderr.split(/\r?\n/))];
      for (const raw of lines) {
        const line = raw.trim();
        if (line.startsWith('[error]')) { preview.add(line); continue; }
        if (line.startsWith('[warn] Code style issues')) continue;
        const match = write ? /^(.+) \d+ms$/.exec(line) : /^\[warn\]\s+(.+)$/.exec(line);
        const name = match?.[1];
        if (!name) continue;
        const file = secondName && path.isAbsolute(name) ? relativeInsideRoot(nativeRoot, name) ?? name : name;
        if (workspaceFileRefusal(file, 'read', root)) continue;
        files.push(cleanPreviewValue(name));
        preview.add(name);
      }
      const success = !result.timedOut && result.status === 0;
      const output = preview.render(
        `Prettier ${write ? 'write' : 'check'}: ${files.length} file(s) reported${result.timedOut ? ' (timed out)' : success ? '' : ' (failed)'}`,
        'Run Prettier --check on the relevant directory.', result.timedOut,
      );
      return { success, output, ...(!success ? { error: output } : {}), data: { root: cleanPreviewValue(root), missing: false, write, files, timedOut: result.timedOut } };
    } catch (error) { return { success: false, error: error instanceof Error ? error.message : String(error) }; }
  }
}
export const FORMAT_PROJECT_TOOL_DEFINITION = { type: 'function' as const, function: { name: 'format_project', description: 'Run project-local Prettier --check or explicit --write.', parameters: { type: 'object', properties: { root: { type: 'string' }, write: { type: 'boolean' }, timeoutMs: { type: 'number' } }, required: ['root'] } } };
