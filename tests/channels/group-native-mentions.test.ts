import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChannelManager, MockChannel, getDMPairing, resetDMPairing, type InboundMessage } from '../../src/channels/core.js';
import { getGroupSecurity, resetGroupSecurity } from '../../src/channels/group-security.js';
import { TelegramChannel } from '../../src/channels/telegram/client.js';
import { DiscordChannel } from '../../src/channels/discord/client.js';
import { SlackChannel } from '../../src/channels/slack/client.js';
import { instantiateChannel, loadChannelConfig } from '../../src/commands/handlers/channel-handlers.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

function group(type: InboundMessage['channel']['type'], content: string, raw?: unknown): InboundMessage {
  return { id: 'fixture', channel: { id: 'group', type, isGroup: true, isDM: false }, sender: { id: '101' }, content, contentType: 'text', timestamp: new Date(), raw };
}

describe('group mentions use the connected bot and persistent channel policy', () => {
  let configDir: string;
  beforeEach(() => {
    configDir = makeTmpDir('cb-native-mentions-');
    resetGroupSecurity();
    resetDMPairing();
    getDMPairing({ enabled: true, pairingChannels: ['telegram'] });
    vi.stubGlobal('fetch', vi.fn(async (url: RequestInfo | URL) => {
      const result = String(url).endsWith('/getMe')
        ? { id: 123456, is_bot: true, first_name: 'Lisa', username: 'lisa_gk10_bot' }
        : true;
      return new Response(JSON.stringify({ ok: true, result, user_id: 'U0ABC', user: 'lisa', team_id: 'T0ABC', team: 'Fixture' }));
    }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    resetDMPairing();
    resetGroupSecurity();
    removeTestDir(configDir);
  });

  it('serves owner 101 with the real Telegram username while unknown 202 stays silent', async () => {
    const channel = new TelegramChannel({ type: 'telegram', enabled: true, token: '123456:fixture', webhookUrl: 'http://127.0.0.1/fixture', enhancedCommands: false, allowedUsers: ['101'] });
    const manager = new ChannelManager();
    const handler = vi.fn(async () => undefined);
    const send = vi.spyOn(channel, 'send');
    manager.registerChannel(channel);
    manager.onMessage(handler);
    const update = (sender: number, text: string) => ({ update_id: sender, message: { message_id: sender, date: 1, chat: { id: -10042, type: 'supergroup' as const }, from: { id: sender, is_bot: false, first_name: 'Fixture' }, text } });
    try {
      await channel.connect();
      expect(channel.acceptsInboundMessage(group('telegram', '/help@lisa_gk10_bot'))).toBe(true);
      await channel.handleWebhook(update(101, '@lisa_gk10_bot bonjour'));
      expect(handler).toHaveBeenCalledTimes(1);
      await channel.handleWebhook(update(202, '@lisa_gk10_bot bonjour'));
      await channel.handleWebhook(update(101, '@buddy bonjour'));
      await channel.handleWebhook(update(101, '@lisa_gk10_bot_suffix bonjour'));
      await channel.handleWebhook(update(101, 'adresse@lisa_gk10_bot bonjour'));
      await channel.handleWebhook(update(101, 'bonjour'));
      expect(handler).toHaveBeenCalledTimes(1);
      expect(send).not.toHaveBeenCalled();
      expect(getDMPairing().listPending()).toHaveLength(0);
    } finally {
      await manager.shutdown();
    }
  });

  it('treats a Telegram reply to the bot as addressed, never a reply to someone else or a stranger', async () => {
    const channel = new TelegramChannel({ type: 'telegram', enabled: true, token: '123456:fixture', webhookUrl: 'http://127.0.0.1/fixture', enhancedCommands: false, allowedUsers: ['101'] });
    const manager = new ChannelManager();
    const handler = vi.fn(async () => undefined);
    const send = vi.spyOn(channel, 'send');
    manager.registerChannel(channel);
    manager.onMessage(handler);
    const chat = { id: -10042, type: 'supergroup' as const };
    const author = (id: number) => ({ id, is_bot: id === 123456, first_name: 'Fixture' });
    const reply = (updateId: number, sender: number, repliedFrom: number, extra: Record<string, unknown> = {}) => ({
      update_id: updateId,
      message: { message_id: updateId, date: 1, chat, from: author(sender), text: 'oui, vas-y', reply_to_message: { message_id: 7, date: 1, chat, from: author(repliedFrom), text: 'Je continue ?' }, ...extra },
    });
    try {
      await channel.connect();
      await channel.handleWebhook(reply(1, 101, 123456));
      expect(handler).toHaveBeenCalledTimes(1);
      expect(handler.mock.calls[0]![0]).toMatchObject({ content: 'oui, vas-y', sender: { id: '101' } });
      await channel.handleWebhook(reply(2, 101, 555));
      await channel.handleWebhook(reply(3, 202, 123456));
      // Forum topic: every post points at the topic creation message, even one the bot opened.
      await channel.handleWebhook(reply(4, 101, 123456, { is_topic_message: true, message_thread_id: 7 }));
      expect(handler).toHaveBeenCalledTimes(1);
      await channel.handleWebhook(reply(5, 101, 123456, { is_topic_message: true, message_thread_id: 3 }));
      expect(handler).toHaveBeenCalledTimes(2);
      expect(send).not.toHaveBeenCalled();
      expect(getDMPairing().listPending()).toHaveLength(0);
    } finally {
      await manager.shutdown();
    }
  });

  it('treats a Discord mention entity or a reply to the bot as addressed', async () => {
    const channel = new DiscordChannel({ type: 'discord', enabled: true, token: 'fixture' });
    const ready = channel as unknown as { handleReady: (data: unknown) => Promise<void> };
    const bot = { id: '123456', username: 'Lisa', discriminator: '0' };
    const other = { id: '555', username: 'Autre', discriminator: '0' };
    try {
      await ready.handleReady({ user: bot, session_id: 'fixture', resume_gateway_url: 'wss://example.invalid' });
      expect(channel.acceptsInboundMessage(group('discord', 'oui', { mentions: [bot] }))).toBe(true);
      expect(channel.acceptsInboundMessage(group('discord', 'oui', { mentions: [], referenced_message: { id: '7', author: bot } }))).toBe(true);
      expect(channel.acceptsInboundMessage(group('discord', 'oui', { mentions: [other], referenced_message: { id: '8', author: other } }))).toBe(false);
      getGroupSecurity().addToBlocklist('101');
      expect(channel.acceptsInboundMessage(group('discord', 'oui', { mentions: [bot] }))).toBe(false);
    } finally {
      await channel.disconnect();
    }
  });

  it('uses the Discord READY user id, including the nickname mention syntax', async () => {
    const channel = new DiscordChannel({ type: 'discord', enabled: true, token: 'fixture' });
    const ready = channel as unknown as { handleReady: (data: unknown) => Promise<void> };
    try {
      await ready.handleReady({ user: { id: '123456', username: 'Lisa', discriminator: '0' }, session_id: 'fixture', resume_gateway_url: 'wss://example.invalid' });
      expect(channel.acceptsInboundMessage(group('discord', '<@123456> bonjour'))).toBe(true);
      expect(channel.acceptsInboundMessage(group('discord', '<@!123456> bonjour'))).toBe(true);
      expect(channel.acceptsInboundMessage(group('discord', '<@999999> bonjour'))).toBe(false);
      expect(channel.acceptsInboundMessage(group('discord', '@buddy bonjour'))).toBe(false);
    } finally {
      await channel.disconnect();
    }
  });

  it('uses the Slack auth.test user id rather than a display name', async () => {
    const channel = new SlackChannel({ type: 'slack', enabled: true, token: 'fixture', socketMode: false });
    try {
      await channel.connect();
      expect(channel.acceptsInboundMessage(group('slack', '<@U0ABC> bonjour'))).toBe(true);
      expect(channel.acceptsInboundMessage(group('slack', '<@UOTHER> bonjour'))).toBe(false);
      expect(channel.acceptsInboundMessage(group('slack', '@buddy bonjour'))).toBe(false);
    } finally {
      await channel.disconnect();
    }
  });

  it('does not impose guessed mentions on channels without a native bot identity', () => {
    const channel = new MockChannel({ type: 'matrix' });
    expect(channel.acceptsInboundMessage(group('matrix', 'bonjour'))).toBe(true);
  });

  it.each(['matrix', 'webchat'])('loads explicit mention gating for %s from channels.json', async (type) => {
    const file = path.join(configDir, 'channels-native-mentions.json');
    fs.writeFileSync(file, JSON.stringify({ channels: [{ type, enabled: true, token: 'fixture', options: { homeserverUrl: 'https://example.invalid', userId: '@bot:example.invalid', groupSecurity: { requireMention: true, mentionPatterns: ['@salon-bot'] } } }] }));
    const entry = loadChannelConfig(file)!.channels[0]!;
    const channel = (await instantiateChannel(entry))!;
    expect(channel.acceptsInboundMessage(group(channel.type, '@salon-bot bonjour'))).toBe(true);
    expect(channel.acceptsInboundMessage(group(channel.type, 'bonjour'))).toBe(false);
  });

  it('loads an explicit opt-out and preserves the global blocklist', async () => {
    const file = path.join(configDir, 'channels-mention-opt-out.json');
    fs.writeFileSync(file, JSON.stringify({ channels: [{ type: 'telegram', enabled: true, token: '123456:fixture', webhookUrl: 'http://127.0.0.1/fixture', options: { enhancedCommands: false, groupSecurity: { requireMention: false } } }] }));
    const channel = (await instantiateChannel(loadChannelConfig(file)!.channels[0]!))!;
    try {
      await channel.connect();
      expect(channel.acceptsInboundMessage(group('telegram', 'bonjour'))).toBe(true);
      getGroupSecurity().addToBlocklist('101');
      expect(channel.acceptsInboundMessage(group('telegram', 'bonjour'))).toBe(false);
    } finally {
      await channel.disconnect();
    }
  });

  it.each([
    { requireMention: 'true' },
    { mentionPatterns: [123] },
  ])('rejects malformed persistent mention policy: %j', (groupSecurity) => {
    expect(() => new MockChannel({ type: 'matrix', options: { groupSecurity } })).toThrow(/options.groupSecurity/);
  });
});
