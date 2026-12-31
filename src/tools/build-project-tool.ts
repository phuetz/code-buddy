import { refuseTrackedSecretExecution } from '../security/tracked-secret-shell.js';
import { runProjectTool } from '../security/project-tool.js';
import * as fs from 'fs/promises';
import * as path from 'path';
import type { ToolResult } from '../types/index.js';
function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }
async function safeRoot(root: string): Promise<string> { if (!path.isAbsolute(root)) throw new Error('root must be absolute'); const resolved = path.resolve(root); if (!(await fs.lstat(resolved)).isDirectory()) throw new Error('root is not a directory'); return resolved; }
function tail(text: string): string { return text.length <= 4000 ? text : text.slice(-4000); }
export class BuildProjectTool {
  readonly name = 'build_project';
  readonly description = 'Run the package.json build script with a bounded timeout and summarize success/failure.';

  async execute(input: unknown): Promise<ToolResult> {
    try {
      if (!isRecord(input)) return { success: false, error: 'Input must be an object' };
      const root = await safeRoot(String(input.root ?? ''));
      const refusal = await refuseTrackedSecretExecution(root);
      if (refusal) return refusal;
      const pkg: unknown = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
      if (!isRecord(pkg) || !isRecord(pkg.scripts) || typeof pkg.scripts.build !== 'string') {
        return { success: false, error: 'package.json must declare scripts.build' };
      }
      const timeoutMs = Math.min(Math.max(Number(input.timeoutMs) || 120_000, 1_000), 600_000);
      const started = Date.now();
      const { status, stdout, stderr, timedOut, error } = await runProjectTool(root, ['npm', 'run', 'build'], [], { timeout: timeoutMs });
      const durationMs = Date.now() - started;
      const code = status === 0 ? 0 : 1;
      return {
        success: !timedOut && code === 0,
        output: `Build ${code === 0 ? 'passed' : 'failed'} in ${durationMs}ms${timedOut ? ' (timed out)' : ''}`,
        ...(error && !timedOut ? { error } : {}),
        data: {
          root, durationMs, exitCode: code, timedOut,
          stdoutTail: tail(stdout), stderrTail: tail(stderr),
        },
      };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
}
export const BUILD_PROJECT_TOOL_DEFINITION = { type: 'function' as const, function: { name: 'build_project', description: 'Run only the declared npm build script.', parameters: { type: 'object', properties: { root: { type: 'string' }, timeoutMs: { type: 'number' } }, required: ['root'] } } };
