import { ToolPreview, cleanPreviewValue, maskKeyLines } from './tool-preview.js';
import { workspaceFileRefusal } from '../security/workspace-file-policy.js';
import { refuseTrackedSecretExecution } from '../security/tracked-secret-shell.js';
import { projectPackage, runProjectTool } from '../security/project-tool.js';
import * as fs from 'fs/promises';
import * as path from 'path';
import type { ToolResult } from '../types/index.js';

export interface LintProjectInput {
  root: string;
  timeoutMs?: number;
}

export interface LintProjectFileSummary {
  filePath: string;
  errors: number;
  warnings: number;
  messages: Array<{ ruleId?: string; severity: number; line?: number; column?: number; message: string }>;
}

export interface LintProjectData {
  root: string;
  eslintPath?: string;
  missing: boolean;
  errorCount: number;
  warningCount: number;
  files: LintProjectFileSummary[];
  timedOut: boolean;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 120_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function safeRoot(root: string): Promise<string> {
  if (root.includes('\0')) throw new Error('root must not contain null bytes');
  if (!path.isAbsolute(root)) throw new Error('root must be an absolute path');
  const resolved = path.resolve(root);
  const parsed = path.parse(resolved);
  if (resolved === parsed.root || ['/etc', '/dev', '/proc', '/sys', '/run'].includes(resolved)) throw new Error(`Refusing unsafe root: ${resolved}`);
  const stat = await fs.lstat(resolved);
  if (!stat.isDirectory()) throw new Error(`root is not a directory: ${resolved}`);
  return resolved;
}

function parseJsonOutput(stdout: string): unknown[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    const start = trimmed.indexOf('[');
    const end = trimmed.lastIndexOf(']');
    if (start >= 0 && end > start) {
      try {
        const parsed = JSON.parse(trimmed.slice(start, end + 1)) as unknown;
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    }
    return [];
  }
}

export class LintProjectTool {
  readonly name = 'lint_project';
  readonly description = 'Run the project-local ESLint binary on a root and summarize JSON errors/warnings by file.';

  async execute(input: unknown): Promise<ToolResult> {
    try {
      if (!isRecord(input)) return { success: false, error: 'Input must be an object' };
      if (typeof input.root !== 'string' || input.root.trim() === '') return { success: false, error: 'root must be a non-empty absolute path' };
      const root = await safeRoot(input.root);
      const refusal = await refuseTrackedSecretExecution(root);
      if (refusal) return refusal;
      const eslintPath = projectPackage(root, 'eslint');
      if (!eslintPath) {
        const data: LintProjectData = { root: cleanPreviewValue(root), missing: true, errorCount: 0, warningCount: 0, files: [], timedOut: false };
        return { success: false, error: 'ESLint not found in node_modules of the project or its repository; no-op.', data };
      }

      const timeoutMs = Math.min(Math.max(Number(input.timeoutMs) || DEFAULT_TIMEOUT_MS, 1_000), MAX_TIMEOUT_MS);
      const { stdout, stderr, timedOut, status: exitCode, error } = await runProjectTool(root, ['npx', 'eslint', '.', '--format', 'json'], [], { timeout: timeoutMs });
      // ESLint reports absolute paths derived from its (canonical) cwd; when the
      // root was given lexically through a symlink (macOS /var → /private/var),
      // relativize against the canonical root too so summaries stay project-relative.
      const rootReal = await fs.realpath(root).catch(() => root);
      const relativize = (filePath: string): string => {
        const rel = path.relative(root, filePath);
        if (!rel) return filePath;
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
          const relReal = path.relative(rootReal, filePath);
          if (relReal && !relReal.startsWith('..') && !path.isAbsolute(relReal)) return relReal;
        }
        return rel;
      };
      const reports = parseJsonOutput(stdout);
      const files: LintProjectFileSummary[] = reports.filter(isRecord).map((report) => {
        // ESLint's JSON formatter includes the original source for diagnostics.
        const source = typeof report.source === 'string' ? maskKeyLines(report.source.split('\n')) : [];
        const messages = Array.isArray(report.messages) ? report.messages.filter(isRecord).map((message) => ({
          ruleId: typeof message.ruleId === 'string' ? message.ruleId : undefined,
          severity: typeof message.severity === 'number' ? message.severity : 0,
          line: typeof message.line === 'number' ? message.line : undefined,
          column: typeof message.column === 'number' ? message.column : undefined,
          message: typeof message.line === 'number' && source[message.line - 1] === '[REDACTED:private_key]'
            ? '[REDACTED:private_key]' : typeof message.message === 'string' ? message.message : '',
        })) : [];
        return {
          filePath: typeof report.filePath === 'string' ? relativize(report.filePath) : 'unknown',
          errors: typeof report.errorCount === 'number' ? report.errorCount : messages.filter((m) => m.severity === 2).length,
          warnings: typeof report.warningCount === 'number' ? report.warningCount : messages.filter((m) => m.severity === 1).length,
          messages,
        };
      }).filter((file) => file.errors > 0 || file.warnings > 0);
      const visibleFiles = files.filter(file => !workspaceFileRefusal(file.filePath, 'read', root));
      const errorCount = visibleFiles.reduce((sum, file) => sum + file.errors, 0);
      const warningCount = visibleFiles.reduce((sum, file) => sum + file.warnings, 0);
      const data: LintProjectData = {
        root: cleanPreviewValue(root), eslintPath: cleanPreviewValue(eslintPath), missing: false,
        errorCount, warningCount, timedOut,
        files: visibleFiles.map(file => ({
          ...file, filePath: cleanPreviewValue(file.filePath),
          messages: file.messages.map(msg => ({
            ...msg, ruleId: msg.ruleId && cleanPreviewValue(msg.ruleId), message: cleanPreviewValue(msg.message),
          })),
        })),
      };
      // ESLint exits 1 with a JSON report when it finds problems; any other
      // failure without a report (exit 2: missing config, crash) analysed nothing.
      if (!timedOut && exitCode !== 0 && reports.length === 0) {
        const detail = error || stderr.trim() || stdout.trim() || `exit code ${exitCode ?? 'unknown'}`;
        return { success: false, error: new ToolPreview().render(`ESLint failed without a report: ${detail}`, 'Check ESLint configuration.'), data };
      }
      const filtered = visibleFiles.length !== files.length;
      const suffix = timedOut ? ' (timed out)' : exitCode !== 0 ? ` (exit code ${exitCode ?? 'unknown'})` : '';
      const preview = new ToolPreview();
      if (stderr.trim()) preview.add(stderr.trim());
      for (const file of data.files) {
        if (!file.messages.length) preview.add(`${file.filePath}: ${file.errors} errors, ${file.warnings} warnings`);
        for (const msg of file.messages) {
          preview.add(`${file.filePath}:${msg.line ?? '?'}:${msg.column ?? '?'} ${msg.ruleId ?? ''} ${msg.message}`);
        }
      }
      const output = preview.render(
        `ESLint: ${errorCount} error(s), ${warningCount} warning(s) in ${visibleFiles.length} file(s)${filtered ? ' (some reports filtered)' : ''}${suffix}`,
        'Run ESLint on the affected file for all diagnostics.', timedOut,
      );
      const success = !timedOut && exitCode === 0 && !files.some(file => file.errors > 0);
      return { success, output, ...(!success ? { error: output } : {}), data };
    } catch (error) {
      return { success: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
}

export const LINT_PROJECT_TOOL_DEFINITION = {
  type: 'function' as const,
  function: {
    name: 'lint_project',
    description: 'Run project-local ESLint and summarize JSON errors/warnings by file. No-ops if ESLint is absent.',
    parameters: {
      type: 'object',
      properties: {
        root: { type: 'string', description: 'Absolute project root to lint' },
        timeoutMs: { type: 'number', description: 'Execution timeout in milliseconds, capped at 120000' },
      },
      required: ['root'],
    },
  },
};
