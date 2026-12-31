/** Offline transport harness: real channel, reminder store, registry and weather formatter.
 * Run with an isolated HOME: node --import tsx scripts/verify-companion-reminders-weather.ts
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import axios from 'axios';
import { SpeechService } from '../src/voice/speech-service.js';
import type { ConfirmationService } from '../src/utils/confirmation-service.js';
import { runCompanionChannelTurn } from '../src/channels/companion-channel-turn.js';
import { resolveCompanionIdentity } from '../src/companion/companion-identity.js';
import { agendaFor, listReminders, whenRemindersPersisted } from '../src/companion/reminders.js';

assert.equal(process.env.CODEBUDDY_QA_ISOLATED, 'true', 'Set CODEBUDDY_QA_ISOLATED=true and an isolated HOME');
const dir = await mkdtemp(join(homedir(), 'reminder-weather-offline-'));
const previousFile = process.env.CODEBUDDY_REMINDERS_FILE;
const adapter = axios.defaults.adapter;
process.env.CODEBUDDY_REMINDERS_FILE = join(dir, 'reminders.json');
const trace: unknown[] = [];
const identity = resolveCompanionIdentity({ channel: 'telegram', chatId: '101', senderId: '101', env: { CODEBUDDY_SENSORY_ALERT_CHAT: '101' } });
const base = { apiKey: 'offline', baseUrl: 'http://offline.invalid', model: 'offline', identity, surface: 'telegram',
  env: { CODEBUDDY_REMINDERS: 'true', CODEBUDDY_COMPANION_TOOLS_ENABLED: 'true' } };
try {
  for (const phrase of [
    'Alexa rappelle moi tous les jours à vingt heures de prendre mes médicaments',
    "Lisa, appelle moi tous les jours à lacture aléatoire de la musique par Lisa et d'artistes Lisa rappelle moi tous les soir à vingt heures de prendre mes médicaments.",
  ]) {
    const reply = await runCompanionChannelTurn({ ...base, messages: [{ role: 'user', content: phrase }],
      chat: async () => { throw new Error('No model call is needed for this reminder'); } });
    const stored = await listReminders();
    assert.equal(stored.length, 1);
    assert.equal(stored[0]?.time, '20:00');
    assert.equal(stored[0]?.date, undefined);
    assert.equal(stored[0]?.days, undefined);
    trace.push({ input: phrase, reply: reply.text, persisted: JSON.parse(await readFile(process.env.CODEBUDDY_REMINDERS_FILE!, 'utf8')) });
  }
  for (const phrase of [
    'Rappelle-moi le nom du film qu’on a vu hier',
    'Peux-tu me lister mes rappels ?',
    'Peux-tu supprimer le rappel des médicaments ?',
    'Rappelle-moi dans 10 minutes de sortir le gâteau',
  ]) {
    let calls = 0;
    const before = await readFile(process.env.CODEBUDDY_REMINDERS_FILE!, 'utf8');
    const reply = await runCompanionChannelTurn({ ...base, voiceInput: true,
      messages: [{ role: 'user', content: phrase }], chat: async () => {
        calls += 1;
        return { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'MODÈLE APPELÉ' } }] };
      } });
    assert.equal(reply.text, 'MODÈLE APPELÉ');
    assert.equal(calls, 1);
    assert.equal(await readFile(process.env.CODEBUDDY_REMINDERS_FILE!, 'utf8'), before);
    trace.push({ input: phrase, model: 'substitut déterministe hors ligne', calls, reply: reply.text, storeUnchanged: true });
  }
  const weekly = await runCompanionChannelTurn({ ...base,
    messages: [{ role: 'user', content: 'Rappelle-moi tous les lundis à 9h de sortir les poubelles' }],
    chat: async () => { throw new Error('No model call is needed for this weekly reminder'); } });
  assert.ok(weekly.text.includes('chaque lundi à 09:00'));
  await whenRemindersPersisted();
  const stored = await listReminders();
  const reminder = stored.find((item) => item.label === 'sortir les poubelles');
  assert.ok(reminder);
  assert.deepEqual(reminder.days, [1]);
  assert.equal(reminder.date, undefined);
  const agenda = agendaFor([reminder], new Date(2026, 10, 8, 0).getTime(), 14);
  assert.deepEqual(agenda.map((item) => new Date(item.at).getDay()), [1, 1]);
  trace.push({ weekly: weekly.text, agenda, persisted: JSON.parse(await readFile(process.env.CODEBUDDY_REMINDERS_FILE!, 'utf8')) });
  axios.defaults.adapter = async (config) => {
    const url = new URL(config.url!);
    trace.push({ transport: 'offline HTTP adapter', path: url.pathname });
    assert.ok(['/v1/search', '/v1/forecast'].includes(url.pathname));
    const data = url.pathname === '/v1/search'
      ? { results: [{ name: 'Épinay-sur-Seine', country: 'France', latitude: 48.95, longitude: 2.31 }] }
      : { current: { temperature_2m: 7, apparent_temperature: 5, weather_code: 3, wind_speed_10m: 5, relative_humidity_2m: 87 },
        daily: { time: ['2026-11-08'], temperature_2m_min: [4], temperature_2m_max: [7], weather_code: [45], precipitation_probability_max: [0] } };
    return { data, status: 200, statusText: 'OK', headers: {}, config };
  };
  let rounds = 0;
  const confirmationService = {
    requestConfirmation: async (request: { toolName: string }) => {
      assert.equal(request.toolName, 'weather');
      trace.push({ consent: 'simulated owner decision for offline weather only', tool: request.toolName });
      return { confirmed: true };
    },
  } as unknown as ConfirmationService;
  const weather = await runCompanionChannelTurn({ ...base, voiceInput: true, confirmationService,
    messages: [{ role: 'user', content: 'Quelle est la météo à Épinay ?' }],
    chat: async (messages, tools) => {
      rounds += 1;
      trace.push({ model: 'deterministic offline substitute', round: rounds, tools: tools.map((tool) => tool.function.name) });
      if (rounds === 1) return { choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: '',
        tool_calls: [{ id: 'offline-weather', type: 'function', function: { name: 'weather', arguments: '{"location":"Épinay-sur-Seine"}' } }] } }] };
      const output = messages.find((message) => message.role === 'tool')?.content;
      trace.push({ toolResult: output });
      return { choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: String(output) } }] };
    },
  });
  assert.equal(weather.spokenText, 'À Épinay-sur-Seine, il fait sept degrés, ressenti cinq, ciel nuageux. Aujourd’hui entre quatre et sept degrés, brouillard, pas de pluie prévue.');
  assert.ok(weather.text.includes('7°C'));
  const spoken: string[] = [];
  const voice = async (text: string) => { spoken.push(text); return Buffer.from('voix factice'); };
  const unavailable = async () => { throw new Error('STT not used'); };
  const speech = new SpeechService({ stt: { 'faster-whisper': unavailable, parakeet: unavailable },
    tts: { piper: voice, pocket: voice, voicebox: voice } }, () => {});
  try { await speech.synthesize(weather.spokenText, { engine: 'piper' }); } finally { speech.close(); }
  assert.equal(spoken[0], weather.spokenText);
  trace.push({ fakeVoiceReceived: spoken[0], writtenText: weather.text, outputMode: weather.outputMode });
  assert.deepEqual(weather.executedTools?.map((tool) => [tool.name, tool.success]), [['weather', true]]);
  trace.push({ output: weather.text, executedTools: weather.executedTools });
  process.stdout.write(JSON.stringify({ success: true, networkRequests: 0, trace }, null, 2) + '\n');
} finally {
  axios.defaults.adapter = adapter;
  await whenRemindersPersisted();
  if (previousFile === undefined) delete process.env.CODEBUDDY_REMINDERS_FILE;
  else process.env.CODEBUDDY_REMINDERS_FILE = previousFile;
  await rm(dir, { recursive: true, force: true });
}
