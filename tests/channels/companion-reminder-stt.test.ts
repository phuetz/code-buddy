import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCompanionChannelTurn } from '../../src/channels/companion-channel-turn.js';
import { createReminderVoiceCoordinator } from '../../src/companion/reminder-voice-auth.js';
import { resolveCompanionIdentity } from '../../src/companion/companion-identity.js';
import { addReminder, listReminders, parseVoiceReminder, whenRemindersPersisted } from '../../src/companion/reminders.js';

const phrases = [
  'Alexa rappelle moi tous les jours à vingt heures de prendre mes médicaments',
  "Lisa, appelle moi tous les jours à lacture aléatoire de la musique par Lisa et d'artistes Lisa rappelle moi tous les soir à vingt heures de prendre mes médicaments.",
];
const identity = resolveCompanionIdentity({ channel: 'telegram', chatId: '101', senderId: '101', env: { CODEBUDDY_SENSORY_ALERT_CHAT: '101' } });
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'companion-reminder-stt-'));
  vi.stubEnv('CODEBUDDY_REMINDERS_FILE', join(dir, 'reminders.json'));
});
afterEach(async () => {
  await whenRemindersPersisted();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});
const turn = (text: string, who = identity) => runCompanionChannelTurn({
  apiKey: 'offline', baseUrl: 'http://unused.invalid', model: 'offline',
  identity: who, surface: 'telegram', env: { CODEBUDDY_REMINDERS: 'true', CODEBUDDY_COMPANION_HISTORY: 'false' },
  messages: [{ role: 'user', content: text }],
  chat: async () => ({ choices: [{ message: { role: 'assistant', content: 'MODÈLE APPELÉ' }, finish_reason: 'stop' }] }),
});
describe('owner reminder requests from real Telegram STT', () => {
  it.each(phrases)('creates the exact request: %s', async (phrase) => {
    const reply = await turn(phrase);
    expect(reply.text).toContain('20:00');
    expect(await listReminders()).toMatchObject([{ label: 'prendre médicaments', time: '20:00', enabled: true }]);
    expect((await listReminders())[0]?.date).toBeUndefined();
    await turn(phrase);
    expect(await listReminders()).toHaveLength(1);
  });
  it.each(['vingt heures', 'huit heures du soir', '20 heures'])('parses daily evening %s without a one-shot date', (hour) => {
    expect(parseVoiceReminder(`rappelle-moi tous les soirs à ${hour} de prendre mes médicaments`)).toEqual({ label: 'prendre médicaments', time: '20:00' });
  });
  it('clarifies an incomplete reminder without invoking personality', async () => {
    expect((await turn('hey rappelle-moi de prendre mes médicaments')).text).toMatch(/quelle heure/i);
    expect(await listReminders()).toEqual([]);
  });
  it('reuses an existing daily reminder despite the spoken prendre prefix', async () => {
    const existing = await addReminder({ label: 'médicaments', time: '20:00' });
    await turn(phrases[0]!);
    expect((await listReminders()).map((item) => item.id)).toEqual([existing.id]);
  });
  it.each(["j’ai un train demain à 20h", 'une note de musique à 20h'])('does not invent a reminder from %s', async (text) => {
    expect((await turn(text)).text).toBe('MODÈLE APPELÉ');
    expect(await listReminders()).toEqual([]);
  });
  it('requires the authenticated owner even in an allowed group', async () => {
    const guest = resolveCompanionIdentity({ channel: 'telegram', chatId: '-100', senderId: '202', isGroup: true, env: { CODEBUDDY_SENSORY_ALERT_CHAT: '-100' } });
    await turn(phrases[0]!, guest);
    expect(await listReminders()).toEqual([]);
  });
});

it('keeps exact noisy STT phrases from authorizing room microphone actions', async () => {
  const coordinator = createReminderVoiceCoordinator({ code: () => 'a1b2c3d4e5f6' });
  const notifyOwner = vi.fn(async () => true);
  const speak = vi.fn(async () => undefined);
  const voice = resolveCompanionIdentity({ channel: 'voice', isVoicePresence: true, robotNamed: true });
  const deps = { identity: voice, robotName: 'Lisa', notifyOwner, speak };
  for (const phrase of phrases) {
    expect(await coordinator.handleVoice(phrase, deps)).toBe(true);
  }
  expect(notifyOwner).not.toHaveBeenCalled();
  expect(await listReminders()).toEqual([]);
  await coordinator.handleVoice('Lisa rappelle-moi tous les soirs à vingt heures de prendre mes médicaments', deps);
  expect(await listReminders()).toEqual([]);
  expect(notifyOwner).toHaveBeenCalledTimes(1);
  expect((await coordinator.confirm('confirme rappel a1b2c3d4e5f6', identity)).success).toBe(true);
  expect((await listReminders())[0]?.time).toBe('20:00');
});

it.each(['mets un rappel pour mes médicaments', 'je voudrais un rappel pour mes médicaments'])('clarifies a reminder it cannot safely parse: %s', async (phrase) => {
  expect((await turn(phrase)).text).toMatch(/quelle heure|reformule/i);
  expect(await listReminders()).toEqual([]);
});
it('asks for the missing task rather than creating an empty reminder', async () => {
  expect((await turn('rappelle-moi tous les soirs à vingt heures')).text).toMatch(/que tu veux|ce que tu veux/i);
  expect(await listReminders()).toEqual([]);
});
