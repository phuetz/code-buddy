/** Validated operator settings for written and spoken weather summaries. */
import { z } from 'zod';

export const WeatherPresentationEnvSchema = z.object({
  CODEBUDDY_WEATHER_FORMAT: z.enum(['auto', 'spoken', 'written']).default('auto'),
  CODEBUDDY_WEATHER_SPOKEN_SURFACES: z.string().default('voice,alexa,telegram-voice,twilio-voice'),
  CODEBUDDY_WEATHER_STRONG_WIND_KMH: z.coerce.number().finite().min(0).max(500).default(40),
  CODEBUDDY_WEATHER_RAIN_PROBABILITY: z.coerce.number().finite().min(0).max(100).default(50),
  CODEBUDDY_WEATHER_SPOKEN_DAYS: z.coerce.number().int().min(1).max(7).default(2),
});

export function weatherPresentationConfig(env: NodeJS.ProcessEnv = process.env) {
  return WeatherPresentationEnvSchema.parse(env);
}
