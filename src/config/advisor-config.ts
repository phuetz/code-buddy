import { z } from 'zod';
import bundled from './data/advisor.json' with { type: 'json' };
import { getConfigManager } from './toml-config.js';
import { getModelPricing, hasModelPricing } from './model-pricing.js';
import { logger } from '../utils/logger.js';

const positive = z.number().int().positive();
export const advisorSchema = z
  .object({
    native_enabled: z.boolean(),
    enabled: z.boolean(),
    model: z.string().min(1).optional(),
    base_url: z.string().min(1).optional(),
    api_key_env: z.string().min(1),
    tool_type: z.string().min(1),
    beta_header: z.string().min(1),
    binding_beta_header: z.string().min(1),
    binding_mismatch_behavior: z.string().min(1),
    pairs: z.record(z.string(), z.array(z.string().min(1))),
    defaults: z.record(z.string(), z.string().nullable()),
    expensive_patterns: z.array(z.string().min(1)),
    expensive_warning: z.string().min(1),
    legacy_model: z.string().min(1),
    max_uses: positive,
    max_tokens: positive,
    conversation_max_uses: z.number().int().nonnegative(),
    expected_calls: z.number().int().nonnegative(),
    cache_threshold: positive,
    cache_ttl: z.enum(['5m', '1h']),
    executor_cache_ttl: z.enum(['5m', '1h']),
    cache_type: z.string().min(1),
    minimum_output_tokens: positive,
    heartbeat_ms: positive,
    max_pause_resumes: positive,
    cache_write_multipliers: z.object({ '5m': z.number().positive(), '1h': z.number().positive() }),
    error_actions: z.record(z.string(), z.enum(['continue', 'disable'])),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    if (cfg.max_tokens < cfg.minimum_output_tokens)
      ctx.addIssue({ code: 'custom', message: 'advisor.max_tokens below API minimum' });
    for (const [executor, advisor] of Object.entries(cfg.defaults)) {
      if (advisor && (!cfg.pairs[executor]?.includes(advisor) || isExpensiveAdvisor(advisor, cfg))) {
        ctx.addIssue({ code: 'custom', message: `Invalid automatic advisor for ${executor}` });
      }
    }
    if (isExpensiveAdvisor(cfg.legacy_model, cfg))
      ctx.addIssue({ code: 'custom', message: 'Expensive automatic legacy advisor' });
  });
export type AdvisorSettings = z.infer<typeof advisorSchema>;
export function getAdvisorSettings(overrides?: unknown): AdvisorSettings {
  return advisorSchema.parse({ ...bundled, ...(overrides ?? getConfigManager().getConfig().advisor ?? {}) });
}
export function isExpensiveAdvisor(model: string, cfg: Pick<AdvisorSettings, 'expensive_patterns'>): boolean {
  return cfg.expensive_patterns.some((pattern) => model.toLowerCase().includes(pattern.toLowerCase()));
}
const warned = new Set<string>();
export function warnExpensiveAdvisor(model: string, cfg: AdvisorSettings): void {
  if (!isExpensiveAdvisor(model, cfg) || warned.has(model)) return;
  const price = getModelPricing(model);
  const known = hasModelPricing(model);
  logger.warn(
    cfg.expensive_warning
      .replace('{model}', model)
      .replace('{input}', known ? String(price.inputPerMillion) : 'unknown')
      .replace('{output}', known ? String(price.outputPerMillion) : 'unknown')
  );
  warned.add(model);
}
