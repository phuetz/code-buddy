/**
 * Opt-in security scan of the code a write tool is about to add, driven by
 * `CODEBUDDY_CODE_VALIDATION` (default off: nothing is scanned and every write
 * path keeps its legacy behaviour).
 *
 * - `warn`: findings are appended to the tool result and journaled.
 * - `block`: a critical/high finding refuses the write before any
 *   confirmation; medium/low findings are still reported as warnings.
 *
 * Only the lines this write ADDS are judged, so a file that already contains a
 * flagged call can still be edited elsewhere. Prose files are not scanned:
 * documentation quoting `os.system(` is not code.
 *
 * @module tools/generated-code-check
 */

import * as path from 'path';
import { validateGeneratedCode, type CodeValidationFinding } from '../security/code-validator.js';
import { auditLogger } from '../security/audit-logger.js';

export type GeneratedCodeMode = 'off' | 'warn' | 'block';

export interface GeneratedCodeWrite {
  /** User-facing path; also selects the language patterns. */
  displayPath: string;
  /** Text the write produces (a fragment or a whole file). */
  newContent: string;
  /** Text it replaces; lines already present there are not judged. */
  baseContent?: string | null;
}

export type GeneratedCodeVerdict =
  | { blocked: false; warning: string }
  | { blocked: true; error: string };

const PROSE_EXTENSIONS = new Set(['.md', '.markdown', '.mdx', '.txt', '.rst', '.adoc']);

export function getGeneratedCodeMode(env: NodeJS.ProcessEnv = process.env): GeneratedCodeMode {
  const raw = (env.CODEBUDDY_CODE_VALIDATION ?? '').trim().toLowerCase();
  return raw === 'warn' || raw === 'block' ? raw : 'off';
}

/** 1-based numbers of the lines of `next` that `base` does not already hold. */
function addedLineNumbers(base: string | null | undefined, next: string): Set<number> {
  const available = new Map<string, number>();
  for (const line of base ? base.split('\n') : []) {
    available.set(line, (available.get(line) ?? 0) + 1);
  }
  const added = new Set<number>();
  for (const [index, line] of next.split('\n').entries()) {
    const left = available.get(line) ?? 0;
    if (left > 0) available.set(line, left - 1);
    else added.add(index + 1);
  }
  return added;
}

function isBlocking(finding: CodeValidationFinding): boolean {
  return finding.severity === 'critical' || finding.severity === 'high';
}

function describe(displayPath: string, findings: CodeValidationFinding[]): string {
  return [
    `${displayPath}:`,
    ...findings.map((f) => `  [${f.severity.toUpperCase()}] L${f.line} ${f.description}: ${f.evidence}`),
  ].join('\n');
}

export function checkGeneratedCode(
  writes: GeneratedCodeWrite[],
  mode: GeneratedCodeMode = getGeneratedCodeMode(),
): GeneratedCodeVerdict {
  if (mode === 'off') return { blocked: false, warning: '' };

  const reports: string[] = [];
  let blocking = false;
  for (const write of writes) {
    if (PROSE_EXTENSIONS.has(path.extname(write.displayPath).toLowerCase())) continue;
    const added = addedLineNumbers(write.baseContent, write.newContent);
    if (added.size === 0) continue;
    const result = validateGeneratedCode(write.newContent, undefined, write.displayPath);
    const findings = result.findings.filter((f) => added.has(f.line));
    if (findings.length === 0) continue;

    const fileBlocking = findings.some(isBlocking);
    blocking ||= fileBlocking;
    auditLogger.log({
      action: 'code_validation',
      decision: fileBlocking ? (mode === 'block' ? 'block' : 'warn') : 'allow',
      source: 'code-validator',
      target: write.displayPath,
      details: findings.map((f) => `${f.severity}:${f.name}@L${f.line}`).join(', '),
      findingsCount: findings.length,
    });
    reports.push(describe(write.displayPath, findings));
  }

  if (reports.length === 0) return { blocked: false, warning: '' };
  if (mode === 'block' && blocking) {
    return {
      blocked: true,
      error:
        'Code validation (CODEBUDDY_CODE_VALIDATION=block) refused this write — nothing was written. ' +
        'Rewrite the flagged lines without the dangerous construct:\n' +
        reports.join('\n'),
    };
  }
  return {
    blocked: false,
    warning: `\n\nCode validation (CODEBUDDY_CODE_VALIDATION=${mode}) flagged the added code:\n${reports.join('\n')}`,
  };
}
