/**
 * Opt-in knobs for two ideas taken from ShinkaEvolve (Sakana AI, Apache-2.0) and
 * applied to the TOOL self-improvement path. Only the ideas are reused; no line of
 * ShinkaEvolve is copied.
 *
 *   CODEBUDDY_SELF_IMPROVE_TOOL_REPAIR=1..3        bounded repair of a refused draft
 *   CODEBUDDY_SELF_IMPROVE_TOOL_INSPIRATIONS=1..4  kept tools shown as inspirations
 *
 * Strict parsing: unset, empty, non-integer or out-of-range ⇒ 0 (feature off, the
 * path stays byte-identical).
 *
 * @module agent/self-improvement/tool-evolution-options
 */

export const TOOL_REPAIR_ENV = 'CODEBUDDY_SELF_IMPROVE_TOOL_REPAIR';
export const TOOL_INSPIRATIONS_ENV = 'CODEBUDDY_SELF_IMPROVE_TOOL_INSPIRATIONS';

export const MAX_TOOL_REPAIR_ATTEMPTS = 3;
export const MAX_TOOL_INSPIRATIONS = 4;

function strictCount(raw: string | undefined, max: number): number {
  if (raw === undefined) return 0;
  const text = raw.trim();
  if (!/^\d+$/.test(text)) return 0;
  const n = Number(text);
  return n >= 1 && n <= max ? n : 0;
}

/** Extra LLM drafts allowed per scenario after a repairable refusal (0 = off). */
export function resolveToolRepairAttempts(env: NodeJS.ProcessEnv = process.env): number {
  return strictCount(env[TOOL_REPAIR_ENV], MAX_TOOL_REPAIR_ATTEMPTS);
}

/** Kept tools injected into the draft prompt as inspirations (0 = off). */
export function resolveToolInspirationCount(env: NodeJS.ProcessEnv = process.env): number {
  return strictCount(env[TOOL_INSPIRATIONS_ENV], MAX_TOOL_INSPIRATIONS);
}
