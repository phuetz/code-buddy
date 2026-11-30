/** Configuration for the experimental in-memory backend; not wired to the voice entrypoint. */
import { z } from 'zod';

const pcmBound = z.number().int().safe().min(2).refine(value => value % 2 === 0, 'PCM16 byte bounds must be even');
const positive = z.number().int().safe().positive();
export const realtimeConfigSchema = z.object({
  version: z.literal(1),
  backend: z.literal('fake'),
  audio: z.object({ sampleRateHz: z.union([z.literal(16000), z.literal(24000)]),
    maxInputBytes: pcmBound, maxOutputBytes: pcmBound }).strict(),
  limits: z.object({ maxHistoryChars: positive, maxItemsPerTurn: positive, maxLogItems: positive, maxToolArgsChars: positive }).strict(),
}).strict();
export type RealtimeConfig = z.infer<typeof realtimeConfigSchema>;
export function parseRealtimeConfig(json: string): RealtimeConfig {
  return realtimeConfigSchema.parse(JSON.parse(json) as unknown);
}
