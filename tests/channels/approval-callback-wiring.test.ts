import { afterEach, expect, it, vi } from 'vitest';
import { ChannelManager } from '../../src/channels/core.js';
import { TelegramChannel } from '../../src/channels/telegram/client.js';
import { DiscordChannel } from '../../src/channels/discord/client.js';
import { SlackChannel } from '../../src/channels/slack/client.js';

afterEach(() => vi.unstubAllGlobals());

it.each(['telegram', 'discord', 'slack'] as const)('%s button callback reaches the same inbound receiver as text', async (type) => {
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ ok: true, result: true }) })));
  const manager = new ChannelManager();
  const receive = vi.fn(async () => undefined);
  manager.onMessage(receive);
  const config = { type, enabled: true, token: 'qa-only', allowedUsers: ['42'] };
  if (type === 'telegram') {
    const channel = new TelegramChannel(config);
    manager.registerChannel(channel);
    await (channel as unknown as { handleCallbackQuery(query: unknown): Promise<void> }).handleCallbackQuery({ id: 'callback', from: { id: 42, first_name: 'QA' }, message: { chat: { id: 42, type: 'private' } }, data: '/approve approval-123' });
  } else if (type === 'discord') {
    const channel = new DiscordChannel(config);
    manager.registerChannel(channel);
    await (channel as unknown as { handleInteraction(payload: unknown): Promise<void> }).handleInteraction({ id: 'callback', type: 3, channel_id: 'chat', user: { id: '42', username: 'QA' }, data: { custom_id: '/approve approval-123' } });
  } else {
    const channel = new SlackChannel(config);
    manager.registerChannel(channel);
    await (channel as unknown as { handleInteraction(payload: unknown): Promise<void> }).handleInteraction({ type: 'block_actions', channel: { id: 'chat' }, user: { id: '42', username: 'QA' }, actions: [{ action_id: 'approve', value: '/approve approval-123' }] });
  }
  await vi.waitFor(() => expect(receive).toHaveBeenCalledOnce());
  expect(receive.mock.calls[0]?.[0]).toMatchObject({ content: '/approve approval-123', sender: { id: '42' } });
  manager.unregisterChannel(type);
});
