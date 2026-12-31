import supportedModels from '../config/data/supported-models.json' with { type: 'json' };
/**
 * Adaptive auto-compact threshold helper.
 *
 * A single percentage of `maxContextTokens` (`CODEBUDDY_AUTOCOMPACT_PCT`) does
 * not fit every model: it wastes room on large windows and leaves too little
 * margin on small ones. This pure function reserves a number of tokens per
 * model family instead: `threshold = maxContextTokens - bufferTokens`, the
 * buffer coming from the bundled table, the `bufferTokensByModel` option or
 * `CODEBUDDY_AUTOCOMPACT_BUFFER_TOKENS`, then an optional percentage.
 * Idea from a comparison with other agents.
 */

/**
 * Default buffer-tokens reservation per model family.
 * Larger models get larger buffers proportional to typical output sizes.
 * Lookup is by case-insensitive substring (so `claude-sonnet-4-6`
 * matches `claude-sonnet`).
 */
const DEFAULT_BUFFER_TABLE: Record<string, number> = supportedModels.autoCompactBuffers;

export interface AutoCompactThresholdOptions {
  /** Per-model buffer override (case-insensitive substring match on model name). */
  bufferTokensByModel?: Record<string, number>;
  /** Single buffer override (wins over per-model table when set). */
  bufferTokens?: number;
  /**
   * Optional percent multiplier (0–100). Applied on top of
   * `(maxContextTokens − buffer)`. When omitted, the threshold equals
   * `maxContextTokens − buffer` (full effective budget).
   */
  percent?: number;
}

/**
 * Pick the buffer-tokens value to apply for a given model.
 * Priority: explicit options.bufferTokens > options.bufferTokensByModel
 * substring match > env CODEBUDDY_AUTOCOMPACT_BUFFER_TOKENS >
 * DEFAULT_BUFFER_TABLE substring match > DEFAULT_BUFFER_TABLE.default.
 *
 * Pure function. Exported for testing.
 */
export function pickBufferTokens(
  model: string | undefined,
  options: Pick<AutoCompactThresholdOptions, 'bufferTokens' | 'bufferTokensByModel'> = {},
): number {
  if (typeof options.bufferTokens === 'number' && Number.isFinite(options.bufferTokens) && options.bufferTokens >= 0) {
    return Math.floor(options.bufferTokens);
  }
  const lcModel = (model ?? '').toLowerCase();
  // Per-call override table
  if (options.bufferTokensByModel) {
    for (const [pattern, value] of Object.entries(options.bufferTokensByModel)) {
      if (lcModel.includes(pattern.toLowerCase())) return Math.max(0, Math.floor(value));
    }
  }
  // Env override
  const envBuf = process.env.CODEBUDDY_AUTOCOMPACT_BUFFER_TOKENS;
  if (envBuf) {
    const n = parseInt(envBuf, 10);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  // Default table
  if (lcModel) {
    for (const [pattern, value] of Object.entries(DEFAULT_BUFFER_TABLE)) {
      if (pattern === 'default') continue;
      if (lcModel.includes(pattern)) return value;
    }
  }
  return supportedModels.autoCompactBuffers.default;
}

/**
 * Compute the auto-compact threshold (in tokens) for a given context
 * window. The returned value is the token count at which compaction
 * should trigger. `getStats(messages).totalTokens >= threshold` →
 * compact now.
 *
 * Algorithm:
 *   1. Pick `buffer` for the model (see pickBufferTokens).
 *   2. `effective = max(0, maxContextTokens − buffer)`.
 *   3. If `percent` is given (1–100), threshold = floor(effective × percent/100).
 *      Otherwise threshold = effective.
 *
 * Pure function. Caller decides where to wire it (typically
 * ContextManagerV2.shouldAutoCompact).
 */
export function computeAutoCompactThreshold(
  maxContextTokens: number,
  model?: string,
  options: AutoCompactThresholdOptions = {},
): number {
  if (!Number.isFinite(maxContextTokens) || maxContextTokens <= 0) return 0;
  const buffer = pickBufferTokens(model, options);
  const effective = Math.max(0, maxContextTokens - buffer);
  if (
    typeof options.percent === 'number' &&
    Number.isFinite(options.percent) &&
    options.percent > 0 &&
    options.percent <= 100
  ) {
    return Math.floor(effective * (options.percent / 100));
  }
  return effective;
}

/** Test-only: read the default table. */
export function _getDefaultBufferTableForTests(): Readonly<Record<string, number>> {
  return DEFAULT_BUFFER_TABLE;
}
