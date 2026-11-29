function positive(value: string | undefined): number | undefined {
  if (!value?.trim()) return undefined;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return undefined;
  return parsed;
}

/**
 * Characters of file text allowed in a single grill request.
 * One character counts as one token, which overestimates code and French,
 * so the excerpts stay inside a 16 384 window even with a 4 096-token answer.
 * `CODEBUDDY_MAX_CONTEXT` / `CODEBUDDY_MAX_TOKENS` are read at call time.
 */
export function grillFactBudgetChars(env: NodeJS.ProcessEnv = process.env): number {
  const context = positive(env.CODEBUDDY_MAX_CONTEXT) ?? 16_384;
  const output = Math.min(positive(env.CODEBUDDY_MAX_TOKENS) ?? 4_096, Math.floor(context / 2));
  const room = context - output - 2_000;
  return Math.min(12_000, Math.max(1_500, room));
}
