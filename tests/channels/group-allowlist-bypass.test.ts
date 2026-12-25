/**
 * With `allowedUsers` configured, a stranger was refused in a direct message
 * but served in a group: DM pairing is on by default, so the sender got
 * `'pair'`, and the pairing check approves every group message. Anyone could
 * create a Telegram group, add the bot and drive the agent. A configured
 * allowlist now also applies to group messages, which are dropped silently.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TelegramChannel } from '../../src/channels/telegram/client.js';
import { DiscordChannel } from '../../src/channels/discord/client.js';

type Emitted = { from: string; isDM: boolean };

describe('a configured allowlist applies to group messages', () => {
  let sent: string[];
  beforeEach(() => {
    sent = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { body?: unknown }) => {
      sent.push(`${String(url).replace(/bot[^/]+/, 'bot<token>')} ${String(init?.body ?? '')}`);
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 });
    }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const update = (id: number, userId: number, chatType: 'private' | 'supergroup', text: string) => ({
    update_id: id,
    message: {
      message_id: id,
      date: Math.floor(Date.now() / 1000),
      chat: { id: chatType === 'private' ? userId : -100123, type: chatType, title: 'g' },
      from: { id: userId, is_bot: false, first_name: 'x', username: `u${userId}` },
      text,
    },
  });

  it('Telegram: drops a group message from a sender outside the allowlist, without replying', async () => {
    const channel = new TelegramChannel({ type: 'telegram', enabled: true, token: '123:ABC', allowedUsers: ['111'] } as never);
    const got: Emitted[] = [];
    channel.on('message', (m: { sender: { id: string }; channel: { isDM: boolean } }) => got.push({ from: m.sender.id, isDM: m.channel.isDM }));

    await channel.handleWebhook(update(2, 999, 'supergroup', 'group msg from stranger') as never);
    await channel.handleWebhook(update(4, 111, 'supergroup', '@buddy group msg from owner') as never);

    expect(got).toEqual([{ from: '111', isDM: false }]);
    expect(sent.filter((call) => call.includes('-100123') && call.includes('sendMessage'))).toEqual([]);
  });

  it('Discord: drops a guild message from a user outside the allowlist', async () => {
    const channel = new DiscordChannel({ type: 'discord', enabled: true, token: 'x', allowedUsers: ['111'] } as never);
    const got: string[] = [];
    channel.on('message', (m: { sender: { id: string } }) => got.push(m.sender.id));
    const handle = (channel as unknown as { handleMessageCreate: (msg: unknown) => Promise<void> }).handleMessageCreate.bind(channel);
    const message = (authorId: string) => ({
      id: `m${authorId}`,
      channel_id: 'c1',
      guild_id: 'g1',
      author: { id: authorId, username: `u${authorId}`, bot: false },
      content: 'hello',
      timestamp: new Date().toISOString(),
      attachments: [],
      embeds: [],
      mentions: [],
    });
    await handle(message('999'));
    await handle(message('111'));
    expect(got).toEqual(['111']);
  });
});
