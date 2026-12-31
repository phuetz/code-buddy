/**
 * Pure formatting helpers for the embedded Activity pane (new shell, cowork/REDESIGN.md slice 2).
 *
 * Turns the raw per-session `TraceStep[]` into a calm, plain-language work-log line per step — the
 * "live reasoning log, not a spinner" UX principle. Kept pure + deterministic so it's unit-tested
 * without a React tree; the component is a thin renderer over these.
 *
 * Labels go through a translator (E8: the Result panel's Journal follows the interface language);
 * it defaults to the app's i18n instance, English unless the user chose another language.
 */
import type { TraceStep, DiffPreview, DiffEntry } from '../types';
import i18n from '../i18n/config';

/** Same call shape as i18next's `t` for the keys used here. */
export type Translate = (key: string, options?: Record<string, unknown>) => string;

const defaultTranslate: Translate = (key, options) => i18n.t(key, options) as string;

export interface ActivityLine {
  id: string;
  glyph: string;
  /** Short human label ("Outil : view_file", "Réflexion", "Réponse"). */
  label: string;
  /** Optional one-line detail (tool target, error, preview). */
  detail?: string;
  status: TraceStep['status'];
  running: boolean;
  error: boolean;
  timestamp: number;
  durationMs?: number;
}

function firstLine(s: string | undefined, max = 120): string | undefined {
  if (!s) return undefined;
  const line = s.replace(/\s+/g, ' ').trim();
  if (!line) return undefined;
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** A compact, human tool target from the tool input (path/query/command when present). */
function toolTarget(input?: Record<string, unknown>): string | undefined {
  if (!input) return undefined;
  const key = ['path', 'file', 'file_path', 'query', 'command', 'pattern', 'url'].find(
    (k) => typeof input[k] === 'string' && (input[k] as string).trim(),
  );
  return key ? firstLine(String(input[key]), 80) : undefined;
}

/** Map one trace step to a calm activity line. */
export function traceStepToLine(step: TraceStep, t: Translate = defaultTranslate): ActivityLine {
  const running = step.status === 'running' || step.status === 'pending';
  const error = step.status === 'error' || step.isError === true;
  let glyph = '•';
  let label = step.title || step.type;
  let detail = firstLine(step.content);

  switch (step.type) {
    case 'thinking':
      glyph = '💭';
      label = t('result.journal.thinking');
      break;
    case 'text':
      glyph = '💬';
      label = t('result.journal.text');
      break;
    case 'tool_call':
      glyph = '🔧';
      label = t('result.journal.tool', { name: step.toolName ?? step.title ?? t('result.journal.toolFallback') });
      detail = toolTarget(step.toolInput) ?? detail;
      break;
    case 'tool_result':
      glyph = error ? '✗' : '✓';
      label = step.toolName ? t('result.journal.resultOf', { name: step.toolName }) : t('result.journal.result');
      detail = firstLine(step.toolOutput) ?? detail;
      break;
  }
  if (error) glyph = '✗';

  return {
    id: step.id,
    glyph,
    label,
    detail,
    status: step.status,
    running,
    error,
    timestamp: step.timestamp,
    durationMs: step.duration,
  };
}

/**
 * Flatten a session's diff previews into the set of changed files, deduped by path (the latest
 * change for each path wins), preserving first-seen order. Powers the Activity pane's reviewable
 * "Fichiers modifiés" section.
 */
export function collectSessionDiffs(previews: readonly DiffPreview[] | undefined): DiffEntry[] {
  if (!previews || previews.length === 0) return [];
  const byPath = new Map<string, DiffEntry>();
  for (const preview of previews) {
    for (const entry of preview.diffs ?? []) {
      if (entry?.path) byPath.set(entry.path, entry); // later preview overwrites → latest state
    }
  }
  return [...byPath.values()];
}

/** One-line status summary for the pane header. */
export function activityStatus(
  steps: readonly TraceStep[],
  activeTurn: { stepId: string } | null,
  t: Translate = defaultTranslate,
): { text: string; busy: boolean } {
  const busy = activeTurn != null || steps.some((s) => s.status === 'running' || s.status === 'pending');
  if (busy) return { text: t('result.journal.status.busy'), busy: true };
  if (steps.some((s) => s.status === 'error' || s.isError)) return { text: t('result.journal.status.error'), busy: false };
  if (steps.length === 0) return { text: t('result.journal.status.empty'), busy: false };
  return { text: t('result.journal.status.done'), busy: false };
}
