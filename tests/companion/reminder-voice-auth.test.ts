import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveCompanionIdentity } from '../../src/companion/companion-identity.js';
import {
  addReminder,
  listReminders,
  openAck,
  resetAcks,
  resetUndo,
  noteCreatedForUndo,
  pendingAcks,
  peekUndo,
  whenRemindersPersisted,
  bypassesAddressGate,
} from '../../src/companion/reminders.js';
import { createReminderVoiceCoordinator } from '../../src/companion/reminder-voice-auth.js';
import { reminderVoiceCoordinator } from '../../src/companion/reminder-voice-auth.js';
import { runCompanionChannelTurn } from '../../src/channels/companion-channel-turn.js';

const NOW = new Date('2026-09-26T08:00:00.000Z').getTime();
const voice = resolveCompanionIdentity({ channel: 'voice', isVoicePresence: true, robotNamed: true });
const owner = resolveCompanionIdentity({
  channel: 'telegram', chatId: '101', senderId: '101',
  env: { CODEBUDDY_SENSORY_ALERT_CHAT: '101' },
});
const guest = resolveCompanionIdentity({ channel: 'telegram', chatId: 'visitor-chat', env: {} });
const groupGuest = resolveCompanionIdentity({
  channel: 'telegram', chatId: '-10042', senderId: '202', isGroup: true,
  env: { CODEBUDDY_SENSORY_ALERT_CHAT: '-10042' },
});
const pwaOwner = resolveCompanionIdentity({
  channel: 'pwa', userId: 'owner-user', env: { CODEBUDDY_OWNER_USER_ID: 'owner-user' },
});

let dir: string;
let speak: ReturnType<typeof vi.fn>;
let notifyOwner: ReturnType<typeof vi.fn>;
let coordinator: ReturnType<typeof createReminderVoiceCoordinator>;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'reminder-voice-auth-'));
  process.env.CODEBUDDY_REMINDERS_FILE = join(dir, 'reminders.json');
  process.env.CODEBUDDY_REMINDER_LOG_FILE = join(dir, 'reminder-log.jsonl');
  process.env.CODEBUDDY_REMINDER_SNOOZE_FILE = join(dir, 'snoozes.json');
  resetAcks();
  resetUndo();
  speak = vi.fn(async () => undefined);
  notifyOwner = vi.fn(async () => true);
  coordinator = createReminderVoiceCoordinator({ now: () => NOW, code: () => 'a1b2c3d4e5f6' });
});

afterEach(async () => {
  await whenRemindersPersisted();
  resetAcks();
  resetUndo();
  await rm(dir, { recursive: true, force: true });
  delete process.env.CODEBUDDY_REMINDERS_FILE;
  delete process.env.CODEBUDDY_REMINDER_LOG_FILE;
  delete process.env.CODEBUDDY_REMINDER_SNOOZE_FILE;
});

const deps = () => ({ identity: voice, robotName: 'Lisa', speak, notifyOwner });

describe('spoken reminder authorization', () => {
  it('ignores a TV greeting followed by an unaddressed reminder; no daily alert is armed', async () => {
    expect(await coordinator.handleVoice('rappelle-moi mes médicaments à 9h', deps())).toBe(true);
    expect(await listReminders()).toEqual([]);
    expect(notifyOwner).not.toHaveBeenCalled();
    expect(speak).not.toHaveBeenCalled();
  });

  it('does not treat a third-person mention or a similar word as a command to Lisa', async () => {
    expect(await coordinator.handleVoice('Lisa est partie et rappelle-moi mes médicaments à 9h', deps())).toBe(true);
    expect(await coordinator.handleVoice('Lise, rappelle-moi mes médicaments à 9h', deps())).toBe(true);
    expect(await listReminders()).toEqual([]);
    expect(notifyOwner).not.toHaveBeenCalled();
  });

  it('keeps an addressed owner request usable through fresh authenticated confirmation', async () => {
    expect(await coordinator.handleVoice('Lisa, rappelle-moi mes médicaments à 9h', deps())).toBe(true);
    expect(await listReminders()).toEqual([]);
    expect(notifyOwner).toHaveBeenCalledTimes(1);
    expect(await coordinator.confirm('confirme rappel a1b2c3d4e5f6', guest)).toMatchObject({ handled: true, success: false });
    expect(await listReminders()).toEqual([]);
    expect(await coordinator.confirm('confirme rappel a1b2c3d4e5f6', owner)).toMatchObject({ handled: true, success: true });
    expect((await listReminders())[0]).toMatchObject({ label: 'médicaments', time: '09:00', enabled: true });
    expect(await coordinator.confirm('confirme rappel a1b2c3d4e5f6', owner)).toMatchObject({ handled: true, success: false });
  });

  it('does not let a member of the alert group confirm for the owner', async () => {
    await coordinator.handleVoice('Lisa, rappelle-moi mes médicaments à 9h', deps());
    expect(groupGuest.role).toBe('guest');
    expect((await coordinator.confirm('confirme rappel a1b2c3d4e5f6', groupGuest)).success).toBe(false);
    expect(await listReminders()).toEqual([]);
    expect((await coordinator.confirm('confirme rappel a1b2c3d4e5f6', owner)).success).toBe(true);
  });

  it.each(["c'est fait", 'dans 10 minutes'])('does not mutate a pending medicine reminder from bare %s', async (phrase) => {
    const reminder = await addReminder({ label: 'médicaments', time: '09:00', now: new Date(NOW) });
    openAck(reminder, NOW);
    expect(bypassesAddressGate(phrase, NOW)).toBe(false);
    expect(await coordinator.handleVoice(phrase, deps())).toBe(true);
    expect(notifyOwner).not.toHaveBeenCalled();
    expect((await listReminders())[0]?.lastDoneAt).toBeUndefined();
    expect(pendingAcks(NOW).map((item) => item.id)).toContain(reminder.id);
  });

  it('does not remove a fresh reminder when the TV says annule', async () => {
    const reminder = await addReminder({ label: 'médicaments', time: '09:00', now: new Date(NOW) });
    noteCreatedForUndo(reminder, NOW);
    expect(bypassesAddressGate('annule', NOW)).toBe(false);
    expect(await coordinator.handleVoice('annule', deps())).toBe(true);
    expect((await listReminders()).map((item) => item.id)).toContain(reminder.id);
    expect(peekUndo('annule', NOW)?.id).toBe(reminder.id);
  });

  it('refuses a stale acknowledgement if the same reminder fires again before confirmation', async () => {
    const reminder = await addReminder({ label: 'médicaments', time: '09:00', now: new Date(NOW) });
    openAck(reminder, NOW);
    await coordinator.handleVoice("Lisa, c'est fait", deps());
    openAck(reminder, NOW + 1);
    expect((await coordinator.confirm('confirme rappel a1b2c3d4e5f6', owner)).success).toBe(false);
    expect((await listReminders())[0]?.lastDoneAt).toBeUndefined();
  });

  it.each(["Lisa, c'est fait", 'Lisa, j’les ai prises'])('lets the owner acknowledge %s after authentication', async (phrase) => {
    const reminder = await addReminder({ label: 'médicaments', time: '09:00', now: new Date(NOW) });
    openAck(reminder, NOW);
    expect(await coordinator.handleVoice('Lisa, je les ai prises ?', deps())).toBe(false);
    expect(notifyOwner).not.toHaveBeenCalled();
    expect(await coordinator.handleVoice(phrase, deps())).toBe(true);
    expect(notifyOwner).toHaveBeenCalledOnce();
    expect((await listReminders())[0]?.lastDoneAt).toBeUndefined();
    expect((await coordinator.confirm('confirme rappel a1b2c3d4e5f6', owner)).success).toBe(true);
    expect((await listReminders())[0]?.lastDoneAt).toBeDefined();
  });

  // Revue Gemini on 089b9e531: an introduction accepted by matchAck must not make Lisa silent.
  it.each([
    'Lisa, oui je les ai pris',
    "Lisa, ok c'est fait",
    'Lisa, voilà je les ai pris',
    'Lisa ah oui je les ai pris',
    "Lisa yes c'est fait",
    'Lisa merci chérie je les ai pris',
    "Lisa j'ai déjà pris mes médicaments",
  ])('asks the owner to confirm %s instead of swallowing the turn', async (phrase) => {
    const reminder = await addReminder({ label: 'médicaments', time: '09:00', now: new Date(NOW) });
    openAck(reminder, NOW);
    expect(await coordinator.handleVoice(phrase, deps())).toBe(true);
    expect(notifyOwner).toHaveBeenCalledOnce();
    expect(speak).toHaveBeenCalledOnce();
    expect((await coordinator.confirm('confirme rappel a1b2c3d4e5f6', owner)).success).toBe(true);
    expect((await listReminders())[0]?.lastDoneAt).toBeDefined();
  });

  // Revue Gemini on 8f6a32af5: an acknowledgement around the robot name was swallowed in silence.
  it.each([
    'Oui Lisa, je les ai pris',
    "Ok Lisa, c'est fait",
    'Merci Lisa, je les ai pris',
    "C'est bon Lisa, c'est fait",
    'Ah oui Lisa je les ai pris',
    'Je les ai pris merci Lisa',
    "C'est fait, Lisa.",
  ])('asks the owner to confirm %s around the robot name', async (phrase) => {
    const reminder = await addReminder({ label: 'médicaments', time: '09:00', now: new Date(NOW) });
    openAck(reminder, NOW);
    expect(await coordinator.handleVoice(phrase, deps())).toBe(true);
    expect(notifyOwner).toHaveBeenCalledOnce();
    expect(speak).toHaveBeenCalledOnce();
    expect((await coordinator.confirm('confirme rappel a1b2c3d4e5f6', owner)).success).toBe(true);
    expect((await listReminders())[0]?.lastDoneAt).toBeDefined();
  });

  it('uses the configured robot name, not the word Lisa, around an acknowledgement', async () => {
    const reminder = await addReminder({ label: 'médicaments', time: '09:00', now: new Date(NOW) });
    openAck(reminder, NOW);
    const nova = { ...deps(), robotName: 'Nova' };
    expect(await coordinator.handleVoice('Oui Nova, je les ai pris', nova)).toBe(true);
    expect(notifyOwner).toHaveBeenCalledOnce();
    expect(await coordinator.handleVoice('Je les ai pris merci Nova', nova)).toBe(true);
    expect(notifyOwner).toHaveBeenCalledTimes(2);
  });

  it.each([
    'Lisa, ah bon je les ai pris',
    "Lisa, ah bon c'est fait",
    'Ah bon Lisa je les ai pris',
    'Oui Lisa, je les ai pris mais pas le bleu',
    "Lisa, c'est fait 👎",
    'Je les ai pris ou pas Lisa',
    "Lisa, j'ai pris mes médicaments du soir",
  ])('leaves %s to the model without any acknowledgement (revue 8f6a32af5)', async (phrase) => {
    // A local morning reminder, so "du soir" names another dose in any time zone.
    const morning = new Date(2026, 8, 26, 9, 0).getTime();
    coordinator = createReminderVoiceCoordinator({ now: () => morning, code: () => 'a1b2c3d4e5f6' });
    const reminder = await addReminder({ label: 'médicaments', time: '09:00', now: new Date(morning) });
    openAck(reminder, morning);
    expect(await coordinator.handleVoice(phrase, deps())).toBe(false);
    expect(notifyOwner).not.toHaveBeenCalled();
    expect(speak).not.toHaveBeenCalled();
    expect((await listReminders())[0]?.lastDoneAt).toBeUndefined();
  });

  it.each([
    "Lisa, j'ai pris mes médicaments ou pas",
    "Lisa j'ai pris mes cachets ce matin mais pas ceux du soir",
    "Lisa j'ai pris mes pilules enfin non pas encore",
    "Lisa c'est fait pour les médicaments ou pas",
    'Lisa je les ai pris je crois',
    "Lisa oui non c'est pas fait",
  ])('leaves %s to the model without any acknowledgement', async (phrase) => {
    const reminder = await addReminder({ label: 'médicaments', time: '09:00', now: new Date(NOW) });
    openAck(reminder, NOW);
    expect(await coordinator.handleVoice(phrase, deps())).toBe(false);
    expect(notifyOwner).not.toHaveBeenCalled();
    expect(speak).not.toHaveBeenCalled();
    expect((await listReminders())[0]?.lastDoneAt).toBeUndefined();
    expect(pendingAcks(NOW).map((item) => item.id)).toContain(reminder.id);
  });

  it('does not authorize a different command through an unmatched acknowledgement', async () => {
    await coordinator.handleVoice(
      "Lisa, oui c'est fait pour autre chose rappelle-moi mes médicaments à 9h",
      deps(),
    );
    expect(notifyOwner).not.toHaveBeenCalled();
    expect(speak).not.toHaveBeenCalled();
    expect(await listReminders()).toEqual([]);
  });

  it('keeps a report pending until the owner confirms the addressed request', async () => {
    const reminder = await addReminder({ label: 'médicaments', time: '09:00', now: new Date(NOW) });
    openAck(reminder, NOW);
    await coordinator.handleVoice('Lisa, dans 10 minutes', deps());
    expect(pendingAcks(NOW).map((item) => item.id)).toContain(reminder.id);
    expect((await coordinator.confirm('confirme rappel a1b2c3d4e5f6', owner)).success).toBe(true);
    expect(pendingAcks(NOW).map((item) => item.id)).not.toContain(reminder.id);
  });

  it('keeps an undo available until the owner confirms the addressed cancellation', async () => {
    const reminder = await addReminder({ label: 'médicaments', time: '09:00', now: new Date(NOW) });
    noteCreatedForUndo(reminder, NOW);
    await coordinator.handleVoice('Lisa, annule', deps());
    expect(peekUndo('annule', NOW)?.id).toBe(reminder.id);
    expect((await listReminders()).map((item) => item.id)).toContain(reminder.id);
    expect((await coordinator.confirm('confirme rappel a1b2c3d4e5f6', owner)).success).toBe(true);
    expect(await listReminders()).toEqual([]);
  });

  it('routes the authenticated channel reply through the live confirmation entry', async () => {
    await reminderVoiceCoordinator.handleVoice('Lisa, rappelle-moi le train à 10h', deps());
    const prompt = notifyOwner.mock.calls[0]?.[0] as string;
    const token = prompt.match(/confirme rappel ([a-f0-9]{12})/)?.[1];
    expect(token).toBeDefined();
    const chat = vi.fn(async () => { throw new Error('LLM must not see confirmation tokens'); });
    const baseTurn = {
      apiKey: 'unused', baseUrl: 'http://invalid.test', model: 'test',
      messages: [{ role: 'user' as const, content: 'confirme rappel ' + token }],
      surface: 'telegram', env: { CODEBUDDY_REMINDERS: 'true' }, chat,
    };
    const denied = await runCompanionChannelTurn({ ...baseTurn, identity: guest });
    expect(denied.text).toContain('refusée');
    expect(await listReminders()).toEqual([]);
    const result = await runCompanionChannelTurn({
      ...baseTurn, identity: owner,
    });
    expect(result.text).toContain('train');
    expect(chat).not.toHaveBeenCalled();
    expect((await listReminders())[0]?.label).toBe('le train');
  });

  it('also accepts a verified PWA owner and rejects an expired request', async () => {
    let clock = NOW;
    const gate = createReminderVoiceCoordinator({ now: () => clock, code: () => 'a1b2c3d4e5f6' });
    await gate.handleVoice('Lisa, rappelle-moi le train à 10h', deps());
    clock += 120_000;
    expect((await gate.confirm('confirme rappel a1b2c3d4e5f6', pwaOwner)).success).toBe(false);
    expect(await listReminders()).toEqual([]);
    clock += 1;
    await gate.handleVoice('Lisa, rappelle-moi le train à 10h', deps());
    expect((await gate.confirm('confirme rappel a1b2c3d4e5f6', pwaOwner)).success).toBe(true);
  });
});
