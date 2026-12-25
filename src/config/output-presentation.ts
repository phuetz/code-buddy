/** Shared output policy. Importable by native and browser speech consumers. */
import { z } from 'zod';
const timeZone = z.string().refine((value) => {
  try { new Intl.DateTimeFormat('fr-FR', { timeZone: value }); return true; } catch { return false; }
}, 'Fuseau horaire IANA invalide');
export const OutputPresentationEnvSchema = z.object({
  CODEBUDDY_OUTPUT_MODE: z.enum(['auto', 'written', 'spoken']).default('auto'),
  CODEBUDDY_OUTPUT_SPOKEN_SURFACES: z.string().default('voice,alexa,telegram-voice,twilio-voice'),
  CODEBUDDY_OUTPUT_TIME_ZONE: timeZone.default(Intl.DateTimeFormat().resolvedOptions().timeZone),
  CODEBUDDY_OUTPUT_SPOKEN_MAX_ITEMS: z.coerce.number().int().min(1).max(10).default(3),
});
export function outputPresentationConfig(env: Record<string, string | undefined> = typeof process === 'undefined' ? {} : process.env) {
  return OutputPresentationEnvSchema.parse(env);
}
