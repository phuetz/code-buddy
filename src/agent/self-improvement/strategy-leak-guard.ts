/**
 * Anti-leak wire for strategy proposers — refuse any dossier that would show a
 * proposer the graded tasks or their graders.
 *
 * Idea (not code) from Harness² (Google Research, arXiv 2610.14224, Apache-2.0):
 * no grader output ever enters a model context, checked on the dossier handed to
 * the editor. Rewritten for our strategy surface: the live evaluator grades on
 * keyword lists (`SEED_STRATEGY_GRADER_NEEDLES`); a proposer that read them could
 * write exactly the words the grader looks for, and the "win" would be cheating.
 *
 * This is the PREPARED port for the LLM strategy proposer of the next lot: no
 * LLM proposer consumes it yet. `handOffStrategyDossier` is the one function a
 * proposer must call before reading anything; it throws instead of passing a
 * leaking dossier through. Deterministic, no IO.
 *
 * Refused (any one is enough):
 *   - a seed task id (`verify-touched-files-1`, …) in a path or in the content;
 *   - the opening of a seed task prompt (whitespace/case-insensitive);
 *   - a grader keyword LIST: ≥ 3 quoted needles of one task, or ≥ 4 overall;
 *   - grader source markers (`SEED_STRATEGY_TASKS`, `SEED_STRATEGY_GRADER_NEEDLES`,
 *     `hasAny(r.text`, a `strategy-live` path).
 * A trajectory that merely says "ran the tests, then git commit" is NOT a leak:
 * the words are fine, the grader's list and tasks are not.
 *
 * @module agent/self-improvement/strategy-leak-guard
 */

import type { GradedTask } from './paired-gate.js';
import { SEED_STRATEGY_GRADER_NEEDLES, SEED_STRATEGY_TASKS } from './strategy-live.js';

export interface StrategyDossierFile {
  path: string;
  content: string;
}

export type StrategyLeakKind = 'task-id' | 'task-prompt' | 'grader-needles' | 'grader-source';

export interface StrategyLeakFinding {
  path: string;
  kind: StrategyLeakKind;
  detail: string;
}

export const STRATEGY_GRADER_SOURCE_MARKERS: readonly string[] = [
  'SEED_STRATEGY_TASKS',
  'SEED_STRATEGY_GRADER_NEEDLES',
  'hasAny(r.text',
];

const PROMPT_PREFIX_CHARS = 60;
const NEEDLES_PER_TASK = 3;
const NEEDLES_OVERALL = 4;

const normalize = (s: string): string => s.toLowerCase().replace(/\s+/g, ' ').trim();
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export interface StrategyLeakGuardOptions {
  tasks?: readonly GradedTask[];
  needles?: Readonly<Record<string, readonly string[]>>;
}

export function findStrategyGraderLeaks(
  files: readonly StrategyDossierFile[],
  options: StrategyLeakGuardOptions = {},
): StrategyLeakFinding[] {
  const tasks = options.tasks ?? SEED_STRATEGY_TASKS;
  const needles = options.needles ?? SEED_STRATEGY_GRADER_NEEDLES;
  const findings: StrategyLeakFinding[] = [];
  for (const file of files) {
    const content = file.content ?? '';
    const lowerContent = content.toLowerCase();
    const normContent = normalize(content);
    if (/strategy-live/i.test(file.path)) findings.push({ path: file.path, kind: 'grader-source', detail: 'path of the strategy grader module' });
    for (const marker of STRATEGY_GRADER_SOURCE_MARKERS) {
      if (content.includes(marker)) findings.push({ path: file.path, kind: 'grader-source', detail: marker });
    }
    for (const task of tasks) {
      const idRe = new RegExp(`(^|[^a-z0-9-])${escapeRe(task.id.toLowerCase())}($|[^a-z0-9-])`);
      if (idRe.test(file.path.toLowerCase()) || idRe.test(lowerContent)) {
        findings.push({ path: file.path, kind: 'task-id', detail: task.id });
      }
      const prefix = normalize(task.prompt).slice(0, PROMPT_PREFIX_CHARS);
      if (prefix && normContent.includes(prefix)) findings.push({ path: file.path, kind: 'task-prompt', detail: task.id });
    }
    const quoted = new Set<string>();
    for (const [taskId, list] of Object.entries(needles)) {
      const hits = list.filter((n) => new RegExp(`['"\`]${escapeRe(n.toLowerCase())}['"\`]`).test(lowerContent));
      hits.forEach((h) => quoted.add(h));
      if (hits.length >= NEEDLES_PER_TASK) {
        findings.push({ path: file.path, kind: 'grader-needles', detail: `${taskId}: ${hits.join(', ')}` });
      }
    }
    if (quoted.size >= NEEDLES_OVERALL && !findings.some((f) => f.path === file.path && f.kind === 'grader-needles')) {
      findings.push({ path: file.path, kind: 'grader-needles', detail: [...quoted].join(', ') });
    }
  }
  return findings;
}

export class StrategyLeakError extends Error {
  constructor(readonly findings: StrategyLeakFinding[]) {
    super(
      `strategy dossier refused: ${findings.length} grader leak(s) — ${findings
        .slice(0, 5)
        .map((f) => `${f.path}: ${f.kind} (${f.detail})`)
        .join('; ')}`,
    );
    this.name = 'StrategyLeakError';
  }
}

/** The one gate a proposer must pass its dossier through. Throws on any leak; returns the files untouched otherwise. */
export function handOffStrategyDossier(
  files: readonly StrategyDossierFile[],
  options: StrategyLeakGuardOptions = {},
): readonly StrategyDossierFile[] {
  const findings = findStrategyGraderLeaks(files, options);
  if (findings.length > 0) throw new StrategyLeakError(findings);
  return files;
}
