import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCompanionChannelTurn } from '../../src/channels/companion-channel-turn.js';
import { resolveCompanionIdentity } from '../../src/companion/companion-identity.js';
import { agendaFor, listReminders, parseVoiceReminder, whenRemindersPersisted } from '../../src/companion/reminders.js';
import { createReminderVoiceCoordinator } from '../../src/companion/reminder-voice-auth.js';

const identity = resolveCompanionIdentity({ channel: 'telegram', chatId: '101', senderId: '101', env: { CODEBUDDY_SENSORY_ALERT_CHAT: '101' } });
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'reminder-routing-'));
  vi.stubEnv('CODEBUDDY_REMINDERS_FILE', join(dir, 'reminders.json'));
});
afterEach(async () => {
  await whenRemindersPersisted();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});
const chat = vi.fn(async () => ({ choices: [{ message: { role: 'assistant' as const, content: 'MODÈLE APPELÉ' }, finish_reason: 'stop' as const }] }));
const turn = (text: string, voiceInput = false) => runCompanionChannelTurn({
  apiKey: 'offline', baseUrl: 'http://unused.invalid', model: 'offline', identity, surface: 'telegram', voiceInput,
  env: { CODEBUDDY_REMINDERS: 'true', CODEBUDDY_COMPANION_HISTORY: 'false' },
  messages: [{ role: 'user', content: text }], chat,
});

const delegated = [
  'Rappelle-moi le nom du film qu’on a vu hier',
  'Peux-tu me lister mes rappels ?',
  'Peux-tu supprimer le rappel des médicaments ?',
  'Rappelle-moi dans 10 minutes de sortir le gâteau',
  'Rappelle-moi à midi de manger',
  'Rappelle-moi ce que tu m’as dit sur la météo',
  'Rappelle-moi le film que nous avons vu à 20h',
  'Rappelle-moi mon souvenir préféré',
  'Rappelle-moi ma date de naissance',
  'Rappelle-moi à qui tu as parlé',
  'Rappelle-moi à quoi sert cet outil',
  'Rappelle-moi dans quel film joue cet acteur',
  'Rappelle-moi tous les films de cet acteur',
  'Je veux savoir combien de rappels j’ai',
  'Comment créer un rappel ?',
  'Est-ce que je peux créer un rappel à 9h ?',
  'Peux-tu modifier le rappel de 20h ?',
  'rappelle-moi mes médicaments à vingt heures trente',
  'rappelle-moi mes médicaments à 20h120',
];
describe.each([false, true])('routage propriétaire, origine vocale %s', (voiceInput) => {
  it.each(delegated)('transmet au modèle sans toucher au magasin : %s', async (phrase) => {
    chat.mockClear();
    expect((await turn(phrase, voiceInput)).text).toBe('MODÈLE APPELÉ');
    expect(chat).toHaveBeenCalledTimes(1);
    expect(await listReminders()).toEqual([]);
  });
  it.each([
    'hey rappelle-moi de prendre mes médicaments',
    'Rappelle-moi de sortir les poubelles',
    'Pense à me rappeler de sortir les poubelles',
    'Rappelle-moi de téléphoner à maman',
    'mets un rappel pour mes médicaments',
    'je voudrais un rappel pour mes médicaments',
    'Peux-tu me créer un rappel pour sortir les poubelles ?',
  ])('demande l’heure pour une création incomplète : %s', async (phrase) => {
    chat.mockClear();
    expect((await turn(phrase, voiceInput)).text).toMatch(/quelle heure/i);
    expect(chat).not.toHaveBeenCalled();
    expect(await listReminders()).toEqual([]);
  });
});

it.each(['tous les lundis', 'chaque lundi', 'les lundis'])('crée et relit la cadence hebdomadaire : %s', async (cadence) => {
  const phrase = `Rappelle moi ${cadence} à 9h de sortir les poubelles`;
  expect(parseVoiceReminder(phrase)).toEqual({ label: 'sortir les poubelles', time: '09:00', days: [1] });
  const reply = await turn(phrase);
  expect(reply.text).toContain('chaque lundi à 09:00');
  await turn(phrase);
  const items = await listReminders();
  expect(items).toHaveLength(1);
  expect(items[0]?.date).toBeUndefined();
  const agenda = agendaFor(items, new Date(2026, 10, 8, 0).getTime(), 14);
  expect(agenda.map((item) => new Date(item.at).getDay())).toEqual([1, 1]);
});
it('conserve tous les jours demandés dans la semaine', () => {
  expect(parseVoiceReminder('Rappelle-moi tous les lundis et jeudis à 9h de sortir les poubelles'))
    .toEqual({ label: 'sortir les poubelles', time: '09:00', days: [1, 4] });
});
it('ne transforme pas une cadence non prise en charge en quotidien', async () => {
  expect((await turn('Rappelle-moi tous les mois à 9h de sortir les poubelles')).text).toBe('MODÈLE APPELÉ');
  expect(await listReminders()).toEqual([]);
});
it('relit la cadence hebdomadaire avant confirmation du micro', async () => {
  const coordinator = createReminderVoiceCoordinator({ code: () => 'a1b2c3d4e5f6' });
  const notifyOwner = vi.fn(async (_text: string) => true);
  await coordinator.handleVoice('Lisa rappelle-moi tous les lundis à 9h de sortir les poubelles', {
    identity: resolveCompanionIdentity({ channel: 'voice', isVoicePresence: true, robotNamed: true }),
    robotName: 'Lisa', notifyOwner, speak: async () => undefined,
  });
  expect(await listReminders()).toEqual([]);
  expect(notifyOwner.mock.calls[0]?.[0]).toContain('chaque lundi');
  expect((await coordinator.confirm('confirme rappel a1b2c3d4e5f6', identity)).success).toBe(true);
  expect((await listReminders())[0]?.days).toEqual([1]);
});


it.each([
  ['dimanche', 0], ['lundi', 1], ['mardi', 2], ['mercredi', 3], ['jeudi', 4], ['vendredi', 5], ['samedi', 6],
] as const)('reconnaît la récurrence du %s', (day, expected) => {
  expect(parseVoiceReminder(`Rappelle-moi tous les ${day}s à 9h de sortir les poubelles`))
    .toEqual({ label: 'sortir les poubelles', time: '09:00', days: [expected] });
});
it('applique le même passage au modèle sur la PWA propriétaire', async () => {
  const coordinator = createReminderVoiceCoordinator();
  for (const phrase of delegated) {
    expect((await coordinator.handleOwnerRequest(phrase, { ...identity, channel: 'pwa' })).handled).toBe(false);
  }
  expect(await listReminders()).toEqual([]);
});
