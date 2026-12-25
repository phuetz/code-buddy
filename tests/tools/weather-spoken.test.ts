import axios from 'axios';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WeatherTool } from '../../src/tools/weather.js';
import { weatherResultForContext } from '../../src/tools/weather-presentation.js';
import { weatherPresentationConfig } from '../../src/config/weather-presentation.js';
import { WeatherExecuteTool } from '../../src/tools/registry/web-tools.js';
import { runCompanionChannelTurn } from '../../src/channels/companion-channel-turn.js';
import { resolveCompanionIdentity } from '../../src/companion/companion-identity.js';

afterEach(() => vi.restoreAllMocks());
function fakeWeather() {
  vi.spyOn(axios, 'get').mockImplementation(async (url) => ({ data: String(url).includes('/v1/search')
    ? { results: [{ name: 'Épinay-sur-Seine', country: 'France', latitude: 48.95, longitude: 2.31 }] }
    : { current: { temperature_2m: 7, apparent_temperature: 5, weather_code: 3, wind_speed_10m: 5, relative_humidity_2m: 87 },
      daily: { time: ['2026-11-08', '2026-11-09'], temperature_2m_min: [4, 3], temperature_2m_max: [7, 8], weather_code: [45, 3], precipitation_probability_max: [0, 80] } },
  }));
}
describe('weather speech for voice origins', () => {
  it('speaks the real example naturally with relative dates', async () => {
    fakeWeather();
    const result = await new WeatherTool().getWeather('Épinay-sur-Seine', 2, 'metric', { surface: 'voice', now: new Date('2026-11-08T12:00:00Z') });
    expect(result.output).toBe("À Épinay-sur-Seine, il fait 7 degrés, ressenti 5, ciel nuageux. Aujourd’hui entre 4 et 7 degrés, brouillard, pas de pluie prévue. Demain entre 3 et 8 degrés, nuageux, pluie probable à 80 pour cent.");
    expect(result.output).not.toMatch(/°|\d{4}-\d{2}-\d{2}|France|☁|🌫|humidité|vent/);
  });
  it('keeps the rich written version for Telegram text', async () => {
    fakeWeather();
    const result = await new WeatherTool().getWeather('Épinay-sur-Seine', 1, 'metric', { surface: 'telegram' });
    expect(result.output).toContain('7°C');
    expect(result.output).toContain('(France)');
  });
});

it.each(['voice', 'alexa', 'telegram-voice', 'twilio-voice'])('selects speech for %s and keeps parallel text independent', async (surface) => {
  fakeWeather();
  const tool = new WeatherTool();
  const [spoken, written] = await Promise.all([
    tool.getWeather('Épinay', 1, 'metric', { surface }),
    tool.getWeather('Épinay', 1, 'metric', { surface: 'telegram' }),
  ]);
  expect(spoken.output).toContain('7 degrés');
  expect(written.output).toContain('7°C');
});

it('validates configurable format, thresholds, surfaces and forecast length', async () => {
  expect(() => weatherPresentationConfig({ CODEBUDDY_WEATHER_FORMAT: 'random' })).toThrow();
  expect(() => weatherPresentationConfig({ CODEBUDDY_WEATHER_RAIN_PROBABILITY: '101' })).toThrow();
  expect(() => weatherPresentationConfig({ CODEBUDDY_WEATHER_STRONG_WIND_KMH: '-1' })).toThrow();
  expect(() => weatherPresentationConfig({ CODEBUDDY_WEATHER_SPOKEN_DAYS: '0' })).toThrow();
  fakeWeather();
  const result = await new WeatherTool().getWeather('Épinay');
  const spoken = weatherResultForContext(result, { surface: 'test', env: {
    CODEBUDDY_WEATHER_SPOKEN_SURFACES: 'test', CODEBUDDY_WEATHER_STRONG_WIND_KMH: '4', CODEBUDDY_WEATHER_SPOKEN_DAYS: '1',
  } });
  expect(spoken.output).toContain('Vent fort à 5 kilomètres par heure');
  expect(spoken.output).not.toContain('Demain');
  expect(weatherResultForContext(result, { surface: 'voice', env: { CODEBUDDY_WEATHER_FORMAT: 'written' } }).output).toContain('7°C');
  expect(weatherResultForContext(result, { surface: 'telegram', env: { CODEBUDDY_WEATHER_FORMAT: 'spoken' } }).output).toContain('7 degrés');
});

it('uses execution context in the real registry adapter, ignoring a model format argument', async () => {
  fakeWeather();
  const result = await new WeatherExecuteTool().execute({ location: 'Épinay', format: 'written' }, { cwd: process.cwd(), extra: { surface: 'voice' } });
  expect(result.output).toContain('7 degrés');
});

it.each([true, false])('routes Telegram voiceInput=%s through the companion tool loop', async (voiceInput) => {
  fakeWeather();
  const identity = resolveCompanionIdentity({ channel: 'telegram', chatId: '101', senderId: '101', env: { CODEBUDDY_SENSORY_ALERT_CHAT: '101' } });
  let calls = 0;
  const result = await runCompanionChannelTurn({
    apiKey: 'offline', baseUrl: 'http://unused.invalid', model: 'offline', identity, surface: 'telegram', voiceInput,
    env: { CODEBUDDY_COMPANION_TOOLS_ENABLED: 'true' }, messages: [{ role: 'user', content: 'la météo ?' }],
    executeTool: async () => new WeatherTool().getWeather('Épinay'),
    chat: async (messages) => {
      calls += 1;
      return { choices: [{ finish_reason: calls === 1 ? 'tool_calls' : 'stop', message: calls === 1
        ? { role: 'assistant', content: '', tool_calls: [{ id: 'weather-offline', type: 'function', function: { name: 'weather', arguments: '{"location":"Épinay"}' } }] }
        : { role: 'assistant', content: String(messages.find((message) => message.role === 'tool')?.content) } }] };
    },
  });
  expect(result.text).toContain('7°C');
  if (voiceInput) expect(result.spokenText).toContain('sept degrés');
  else expect(result.spokenText).toBeUndefined();
  expect(result.executedTools).toMatchObject([{ name: 'weather', success: true }]);
});

it('conserve la météo brute si le format configuré est invalide', async () => {
  fakeWeather();
  const result = await new WeatherTool().getWeather('Épinay', 1, 'metric', { surface: 'voice', env: { CODEBUDDY_WEATHER_FORMAT: 'invalid' } });
  expect(result.success).toBe(true);
  expect(result.output).toContain('7°C');
});

it.each([
  ['drizzle', 'de la bruine'], ['showers', 'des averses'], ['fog', 'du brouillard'],
  ['mist', 'de la brume'], ['sleet', 'de la neige fondue'], ['windy', 'du vent'],
  ['unknown', 'conditions inconnues'],
] as const)('formule naturellement la condition %s', (condition, expected) => {
  const result = weatherResultForContext({ success: true, output: 'écrit', data: {
    type: 'weather', location: 'Épinay', units: 'metric', current: { temperature: 7, condition }, forecast: [],
  } }, { surface: 'alexa', env: {} });
  expect(result.output).toContain(`, ${expected}.`);
  expect(result.output).not.toMatch(/ciel (bruine|averses|brouillard|brume|neige fondue|venteux|conditions)/);
});
it.each(['telegram', 'cli', 'voice'])('préserve les données écrites si la configuration parlée est invalide : %s', async (surface) => {
  fakeWeather();
  const tool = new WeatherTool();
  const written = await tool.getWeather('Épinay', 1, 'metric', { env: {} });
  const result = await tool.getWeather('Épinay', 1, 'metric', { surface,
    env: { CODEBUDDY_WEATHER_RAIN_PROBABILITY: 'beaucoup' },
  });
  expect(result.success).toBe(true);
  expect(result.output).toBe(written.output);
  expect(result.data).toEqual(written.data);
});
