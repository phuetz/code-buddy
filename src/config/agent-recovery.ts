import { z } from 'zod';
import bundled from './data/agent-recovery.json' with { type: 'json' };

/** CODEBUDDY_MAX_EMPTY_RETRIES remains the per-user override (0 disables). */
export const agentRecoveryDefaults = z.object({
  maxEmptyRetries: z.number().int().nonnegative(),
}).strict().parse(bundled);
