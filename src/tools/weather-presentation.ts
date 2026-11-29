import type { ToolResult } from '../types/index.js';
import { isWeatherData } from '../renderers/types.js';
import { CONDITION_LABEL_FR } from '../renderers/weather-conditions.js';
import { weatherPresentationConfig } from '../config/weather-presentation.js';
import { logger } from '../utils/logger.js';

const SPOKEN_CONDITION: Partial<Record<keyof typeof CONDITION_LABEL_FR, string>> = {
  drizzle: 'de la bruine', showers: 'des averses', fog: 'du brouillard', mist: 'de la brume',
  sleet: 'de la neige fondue', windy: 'du vent', unknown: 'conditions inconnues',
};

export interface WeatherPresentationContext {
  surface?: string;
  voiceInput?: boolean;
  env?: NodeJS.ProcessEnv;
  now?: Date;
}

/** Select by trusted transport metadata, never by model-generated tool arguments. */
export function weatherResultForContext(result: ToolResult, context: WeatherPresentationContext = {}): ToolResult {
  if (!result.success || !isWeatherData(result.data)) return result;
  let config: ReturnType<typeof weatherPresentationConfig>;
  try {
    config = weatherPresentationConfig(context.env);
  } catch {
    logger.warn('Configuration météo invalide : vérifie les réglages CODEBUDDY_WEATHER. Rendu écrit conservé.');
    return result;
  }
  const surface = context.voiceInput && context.surface === 'telegram' ? 'telegram-voice' : context.surface;
  const spoken = config.CODEBUDDY_WEATHER_FORMAT === 'spoken' ||
    (config.CODEBUDDY_WEATHER_FORMAT === 'auto' && Boolean(surface &&
      config.CODEBUDDY_WEATHER_SPOKEN_SURFACES.split(',').map((value) => value.trim()).includes(surface)));
  if (!spoken) return result;
  const data = result.data;
  const current = data.current;
  if (!current || !Number.isFinite(current.temperature) || typeof data.location !== 'string') return result;
  const degree = data.units === 'imperial' ? 'degrés Fahrenheit' : 'degrés';
  const parts = [`À ${data.location.split(',')[0]}, il fait ${Math.round(current.temperature)} ${degree}` +
    (current.feelsLike !== undefined ? `, ressenti ${Math.round(current.feelsLike)}` : '') +
    `, ${SPOKEN_CONDITION[current.condition] ?? `ciel ${CONDITION_LABEL_FR[current.condition]}`}.`];
  const wind = current.windSpeed;
  const windKmh = wind === undefined ? 0 : data.units === 'imperial' ? wind * 1.609344 : wind;
  if (wind !== undefined && windKmh >= config.CODEBUDDY_WEATHER_STRONG_WIND_KMH) {
    parts.push(`Vent fort à ${Math.round(wind)} ${data.units === 'imperial' ? 'miles' : 'kilomètres'} par heure.`);
  }
  // Open-Meteo daily rows are local calendar days at the requested location. Anchor to
  // the first row (today at that location), so midnight on the server cannot shift them.
  const today = context.now ? localDay(context.now) : data.forecast?.[0]?.date;
  const tomorrow = today ? nextDay(today) : undefined;
  for (const day of (data.forecast ?? []).slice(0, config.CODEBUDDY_WEATHER_SPOKEN_DAYS)) {
    const label = day.date === today ? 'Aujourd’hui' : day.date === tomorrow ? 'Demain'
      : new Date(`${day.date}T12:00:00Z`).toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' });
    const rain = day.precipitation === 0 ? ', pas de pluie prévue'
      : day.precipitation !== undefined && day.precipitation >= config.CODEBUDDY_WEATHER_RAIN_PROBABILITY
        ? `, pluie probable à ${Math.round(day.precipitation)} pour cent` : '';
    parts.push(`${label} entre ${Math.round(day.low)} et ${Math.round(day.high)} ${degree}, ${CONDITION_LABEL_FR[day.condition]}${rain}.`);
  }
  return { ...result, output: parts.join(' ') };
}

function localDay(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function nextDay(day: string): string {
  const date = new Date(`${day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}
