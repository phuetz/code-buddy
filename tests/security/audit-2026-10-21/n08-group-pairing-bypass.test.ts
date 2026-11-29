/**
 * Audit de sécurité du 21/10/2026, constat n° 8 (high).
 *
 * Avec l'appairage DM (actif par défaut) et SANS liste blanche statique — le
 * cas d'un simple `TELEGRAM_BOT_TOKEN` —, `checkDMPairing()` approuvait tout
 * message non direct : il suffisait d'ajouter le bot à un groupe (Telegram),
 * une guilde (Discord) ou un salon (Slack) pour piloter l'agent du canal sans
 * être appairé. Le correctif du 19/10 ne couvrait que le cas avec liste blanche.
 *
 * Banc : les vrais adaptateurs, le vrai gestionnaire d'appairage, aucun réseau.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TelegramChannel } from '../../../src/channels/telegram/client.js';
import { DiscordChannel } from '../../../src/channels/discord/client.js';
import { SlackChannel } from '../../../src/channels/slack/client.js';
import { getDMPairing, resetDMPairing } from '../../../src/channels/dm-pairing.js';

describe('audit n° 8 — messages de groupe sans liste blanche ni appairage', () => {
  let sent: string[];

  beforeEach(() => {
    vi.stubEnv('DM_PAIRING_ENABLED', '');
    resetDMPairing();
    sent = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { body?: unknown }) => {
      sent.push(`${String(url).replace(/bot[^/]+/, 'bot<token>')} ${String(init?.body ?? '')}`);
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    resetDMPairing();
  });

  const telegramUpdate = (id: number, userId: number, text: string) => ({
    update_id: id,
    message: {
      message_id: id,
      date: Math.floor(Date.now() / 1000),
      chat: { id: -100123, type: 'supergroup', title: 'groupe' },
      from: { id: userId, is_bot: false, first_name: 'x', username: `u${userId}` },
      text,
    },
  });

  it("Telegram : un inconnu n'atteint pas l'agent depuis un groupe, et le bot ne répond pas dans le groupe", async () => {
    const channel = new TelegramChannel({ type: 'telegram', enabled: true, token: '123:ABC' } as never);
    const got: string[] = [];
    channel.on('message', (m: { sender: { id: string } }) => got.push(m.sender.id));

    await channel.handleWebhook(telegramUpdate(2, 999, 'lance un outil') as never);

    expect(got).toEqual([]);
    expect(sent.filter((call) => call.includes('-100123') && call.includes('sendMessage'))).toEqual([]);
  });

  it('Telegram : un expéditeur appairé reste servi dans un groupe', async () => {
    await getDMPairing().approveDirectly('telegram', '111');
    const channel = new TelegramChannel({ type: 'telegram', enabled: true, token: '123:ABC' } as never);
    const got: string[] = [];
    channel.on('message', (m: { sender: { id: string } }) => got.push(m.sender.id));

    await channel.handleWebhook(telegramUpdate(3, 111, 'bonjour') as never);

    expect(got).toEqual(['111']);
  });

  it("Discord : un inconnu n'atteint pas l'agent depuis une guilde", async () => {
    const channel = new DiscordChannel({ type: 'discord', enabled: true, token: 'x' } as never);
    const got: string[] = [];
    channel.on('message', (m: { sender: { id: string } }) => got.push(m.sender.id));
    const handle = (channel as unknown as { handleMessageCreate: (msg: unknown) => Promise<void> })
      .handleMessageCreate.bind(channel);
    await handle({
      id: 'm1', channel_id: 'c1', guild_id: 'g1',
      author: { id: '999', username: 'u999', bot: false },
      content: 'bonjour', timestamp: new Date().toISOString(),
      attachments: [], embeds: [], mentions: [],
    });
    expect(got).toEqual([]);
  });

  it("Slack : un inconnu n'atteint pas l'agent depuis un salon", async () => {
    const channel = new SlackChannel({ type: 'slack', enabled: true, token: 'xoxb-factice' } as never);
    const internals = channel as unknown as Record<string, unknown>;
    const replies: string[] = [];
    internals.send = async (m: { channelId: string }) => {
      replies.push(m.channelId);
      return { success: true };
    };
    internals.getChannelInfo = async () => ({ id: 'C1', name: 'general', is_im: false, is_channel: true });
    internals.getUserInfo = async () => ({ id: 'UOTHER', name: 'membre' });
    const got: string[] = [];
    channel.on('message', (m: { sender: { id: string } }) => got.push(m.sender.id));
    const handleEvent = (internals.handleEvent as (e: unknown) => Promise<void>).bind(channel);

    await handleEvent({ type: 'message', channel_type: 'channel', user: 'UOTHER', channel: 'C1', text: 'bonjour', ts: '1.1' });

    expect(got).toEqual([]);
    expect(replies).toEqual([]);
  });
});
