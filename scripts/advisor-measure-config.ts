import { z } from 'zod';

export const advisorMeasureSchema = z
  .object({
    smoke: z
      .object({
        model: z.string(),
        task: z.string(),
        system: z.string(),
        max_tool_rounds: z.number().int().positive(),
      })
      .optional(),
    budget_usd: z.number().positive(),
    repetitions: z.number().int().positive(),
    endpoint: z.string().url(),
    max_tokens: z.number().int().positive(),
    max_requests_per_run: z.number().int().positive(),
    reserve_usd: z.number().positive(),
    timeout_ms: z.number().positive(),
    allowed_models: z.array(z.string()),
    configurations: z.array(z.object({ name: z.string(), model: z.string(), advisor: z.boolean() })),
    task: z.string(),
    checks: z.string(),
    advisor_overrides: z.record(z.string(), z.unknown()),
  })
  .strict();
