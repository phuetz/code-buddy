/**
 * Closed plan-posture catalogue.
 *
 * The names live in `data/plan-posture-tools.json` and are validated when this
 * module loads. There is no user overlay: an overlay that could add
 * `web_scrape` or `terminate` would reopen the list the owner closed on
 * 2026-11-11. Callers must apply the list only inside plan mode.
 */
import bundled from './data/plan-posture-tools.json' with { type: 'json' };

const TOOL_NAME = /^[a-z][a-z0-9_]*$/;

export function parsePlanPostureTools(value: unknown): readonly string[] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid plan posture list: root must be an object');
  }
  const root = value as Record<string, unknown>;
  for (const key of Object.keys(root)) {
    if (key !== 'tools' && key !== 'note') {
      throw new Error(`Unknown plan posture field: ${key}`);
    }
  }
  if (root.note !== undefined && (typeof root.note !== 'string' || root.note.trim() === '')) {
    throw new Error('Invalid plan posture list: note');
  }
  if (!Array.isArray(root.tools) || root.tools.length === 0) {
    throw new Error('Invalid plan posture list: tools');
  }
  const names: string[] = [];
  const seen = new Set<string>();
  for (const item of root.tools) {
    if (typeof item !== 'string' || !TOOL_NAME.test(item)) {
      throw new Error('Invalid plan posture list: tool name');
    }
    if (seen.has(item)) {
      throw new Error(`Invalid plan posture list: duplicate ${item}`);
    }
    seen.add(item);
    names.push(item);
  }
  return Object.freeze(names);
}

/** Shipped names, in file order. Invalid bundled data fails at import. */
export const PLAN_POSTURE_TOOLS: readonly string[] = parsePlanPostureTools(bundled);

const PLAN_POSTURE_TOOL_SET: ReadonlySet<string> = new Set(PLAN_POSTURE_TOOLS);

/** `toolName` must already be the canonical tool name. */
export function isPlanPostureTool(toolName: string): boolean {
  return PLAN_POSTURE_TOOL_SET.has(toolName);
}
