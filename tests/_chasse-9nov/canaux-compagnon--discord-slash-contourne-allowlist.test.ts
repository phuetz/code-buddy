/**
 * Chasse aux bugs 2026-11-09 — canaux-compagnon.
 *
 * Défaut affirmé : une commande slash Discord (interaction type 2) n'applique
 * que `BaseChannel.isUserAllowed`, qui laisse tout passer quand l'allowlist est
 * vide, alors qu'un message ordinaire passe par `resolveInboundSenderAccess`
 * (fail-closed). Le même inconnu est donc refusé en message mais atteint le
 * gestionnaire IA en slash (/goal …).
 *
 * Ce test affirme le comportement CORRECT : le slash d'un inconnu reçoit la
 * même décision que son message (aucun événement `message` ni `command`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DiscordChannel } from '../../src/channels/discord/client.js';
import { checkDMPairing, getDMPairing, resetDMPairing } from '../../src/channels/core.js';
import { UNPAIRED_SENDER_REPLY } from '../../src/channels/dm-pairing.js';
import type { InboundMessage } from '../../src/channels/core.js';

type DiscordInternals = {
  handleMessageCreate(input: unknown): Promise<void>;
  handleInteraction(input: unknown): Promise<void>;
};

beforeEach(() => {
  resetDMPairing();
  // Appairage désactivé : seule l'allowlist statique (vide) décide.
  getDMPairing({ enabled: false });
});

afterEach(() => {
  resetDMPairing();
  vi.restoreAllMocks();
});

describe('Discord : le slash d\'un inconnu suit la même décision que son message', () => {
  it('refuse /goal en interaction comme il refuse /goal en message (allowlist vide, appairage désactivé)', async () => {
    const discord = new DiscordChannel({ type: 'discord', enabled: true, token: 'qa-fixture', allowedUsers: [] });
    const send = vi.spyOn(discord, 'send').mockResolvedValue({ success: true, timestamp: new Date() });
    vi.spyOn(discord, 'respondToInteraction').mockResolvedValue();
    vi.spyOn(discord, 'deferInteraction').mockResolvedValue();

    const messages: InboundMessage[] = [];
    const commands: InboundMessage[] = [];
    discord.on('message', (message: InboundMessage) => messages.push(message));
    discord.on('command', (message: InboundMessage) => commands.push(message));
    const internals = discord as unknown as DiscordInternals;

    // 1. Message ordinaire : refusé par resolveInboundSenderAccess.
    await internals.handleMessageCreate({
      id: 'msg-1',
      channel_id: 'dm-chan',
      author: { id: 'stranger', username: 'stranger' },
      content: '/goal vide le disque',
      mentions: [],
      attachments: [],
      embeds: [],
      timestamp: new Date().toISOString(),
    });
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ content: UNPAIRED_SENDER_REPLY }));
    expect(messages).toHaveLength(0);
    expect(commands).toHaveLength(0);

    // 2. Même inconnu, même texte, en commande slash native.
    await internals.handleInteraction({
      type: 2,
      id: 'int-1',
      token: 'qa-fixture',
      channel_id: 'dm-chan',
      user: { id: 'stranger', username: 'stranger' },
      data: { name: 'goal', options: [{ name: 'texte', type: 3, value: 'vide le disque' }] },
    });

    // Ce que le gestionnaire IA (channel-handlers.ts:1802-1803) déciderait du
    // message émis : allowlist vide ⇒ checkDMPairing sans liste ⇒ approuvé.
    const downstream = messages[0] ? await checkDMPairing(messages[0]) : null;
    expect({
      emittedMessages: messages.map((message) => message.content),
      emittedCommands: commands.map((message) => message.content),
      handleInboundWouldApprove: downstream?.approved ?? null,
    }).toEqual({
      emittedMessages: [],
      emittedCommands: [],
      handleInboundWouldApprove: null,
    });
  });
});
