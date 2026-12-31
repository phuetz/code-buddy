import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import defaults from './defaults.json' with { type: 'json' };

const count = z.number().int().positive();
export const configSchema = z.object({
  prunePrompts: count, pruneMinSessions: count, pruneSessions: count,
  confirmations: count, analysisEverySessions: count,
  maxSessions: count.max(1000), maxTools: count.max(5000), maxFacts: count.max(100),
  maxFactChars: count.max(1000), maxContextChars: count.max(8000),
  maxStateBytes: count.max(1048576), maxDigestChars: count.max(10000),
  judgeConfidence: z.number().min(0).max(1),
  auxiliaryTimeoutMs: count.max(60000), auxiliaryMaxTokens: count.max(2048),
  auxiliaryModel: z.string().max(200),
  cacheWrite5mMultiplier: z.number().positive(), cacheWrite1hMultiplier: z.number().positive(),
  coreTools: z.array(z.string().min(1).max(100)).max(200),
  commandAlternatives: z.array(z.object({ failed: z.string().min(1).max(100), working: z.string().min(1).max(100) }).strict()).max(30),
}).strict();
export type EconomizerConfig = z.infer<typeof configSchema>;
export function userStateRoot(): string {
  return process.env.CODEBUDDY_HOME || join(homedir(), '.codebuddy');
}
export function loadEconomizerConfig(): EconomizerConfig {
  const base = configSchema.parse(defaults);
  const file = join(userStateRoot(), 'economizer.json');
  try {
    if (statSync(file).size > base.maxStateBytes) return base;
    const overlay = configSchema.partial().parse(JSON.parse(readFileSync(file, 'utf8')));
    // An overlay may add protections, never remove the bundled core.
    return configSchema.parse({ ...base, ...overlay, coreTools: [...new Set([...base.coreTools, ...(overlay.coreTools ?? [])])] });
  } catch { return base; }
}
export function economizerEnabled(): boolean {
  return ['TOOLS', 'FACTS', 'JUDGE', 'COST'].some(key => process.env[`CODEBUDDY_ECONOMIZER_${key}`] === 'true');
}
