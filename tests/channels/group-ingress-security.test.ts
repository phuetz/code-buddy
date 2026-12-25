import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChannelManager, MockChannel, checkDMPairing, getDMPairing, resetDMPairing, resolveInboundSenderAccess, type InboundMessage } from '../../src/channels/core.js';
import { getGroupSecurity, resetGroupSecurity } from '../../src/channels/group-security.js';
import { TelegramChannel } from '../../src/channels/telegram/client.js';

function groupMessage(content = '@buddy hello'): InboundMessage {
  return {
    id: 'group-message',
    channel: { id: '-10042', type: 'telegram', isGroup: true, isDM: false },
    sender: { id: '202', username: 'owner' },
    content, contentType: 'text', timestamp: new Date(),
  };
}

describe('group ingress trust boundary', () => {
  beforeEach(() => {
    resetDMPairing();
    resetGroupSecurity();
    getDMPairing({ enabled: true, pairingChannels: ['telegram'] });
  });
  afterEach(() => {
    resetDMPairing();
    resetGroupSecurity();
  });

  it('denies an unknown group sender without generating a pairing request', async () => {
    const result = await checkDMPairing(groupMessage());
    expect(result.approved).toBe(false);
    expect(result.code).toBeUndefined();
    expect(getDMPairing().listPending()).toHaveLength(0);
  });

  it('does not let an empty static allowlist admit a group stranger', () => {
    expect(resolveInboundSenderAccess({ allowedUsers: [], identities: ['202'], pairingRequired: true, isDirect: false })).toBe('ignore');
  });

  it('never grants group access from a username or with pairing disabled', async () => {
    expect(resolveInboundSenderAccess({ allowedUsers: ['@owner'], identities: ['202', 'owner'], pairingRequired: true, isDirect: false })).toBe('ignore');
    resetDMPairing();
    getDMPairing({ enabled: false });
    expect((await checkDMPairing(groupMessage())).approved).toBe(false);
  });

  it('keeps paired senders and statically configured ids usable in groups', async () => {
    expect((await checkDMPairing(groupMessage(), ['202'])).approved).toBe(true);
    await getDMPairing().approveDirectly('telegram', '202');
    expect((await checkDMPairing(groupMessage())).approved).toBe(true);
    expect(resolveInboundSenderAccess({ identities: ['202'], pairingRequired: true, pairingApproved: true, isDirect: false })).toBe('allow');
    expect(resolveInboundSenderAccess({ allowedUsers: ['202'], identities: ['202'], pairingRequired: true, isDirect: false })).toBe('allow');
  });

  it('counts message/command events once for a group rate limit and leaves DMs usable', async () => {
    getGroupSecurity().addGroup({ groupId: '-10042', channelType: 'telegram', activationMode: 'active', maxMessagesPerMinute: 1 });
    const manager = new ChannelManager();
    const channel = new MockChannel({ type: 'telegram' });
    const handler = vi.fn(async () => undefined);
    const command = vi.fn();
    manager.registerChannel(channel);
    manager.onMessage(handler);
    manager.on('command', command);
    try {
      channel.simulateMessage('/help', groupMessage('/help'));
      channel.simulateMessage('/help', groupMessage('/help'));
      channel.simulateMessage('DM', { channel: { id: '202', type: 'telegram', isDM: true } });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(handler).toHaveBeenCalledTimes(2);
      expect(command).toHaveBeenCalledTimes(1);
    } finally {
      await manager.shutdown();
    }
  });

  it('gates the real Telegram adapter before enhanced commands and counts accepted input once', async () => {
    const security = getGroupSecurity();
    security.addGroup({ groupId: '-10042', channelType: 'telegram', activationMode: 'inactive' });
    const manager = new ChannelManager();
    const channel = new TelegramChannel({ type: 'telegram', enabled: true, token: '123:synthetic-fixture', allowedUsers: ['101'] });
    const enhanced = vi.spyOn(channel as unknown as { routeEnhancedCommand: () => Promise<boolean> }, 'routeEnhancedCommand').mockResolvedValue(false);
    const send = vi.spyOn(channel, 'send');
    const handler = vi.fn(async () => undefined);
    manager.registerChannel(channel);
    manager.onMessage(handler);
    const update = (id: number, sender: number) => ({ update_id: id, message: { message_id: id, date: 1, chat: { id: -10042, type: 'supergroup' as const }, from: { id: sender, is_bot: false, first_name: 'Fixture' }, text: '/help' } });
    try {
      await channel.handleWebhook(update(1, 202));
      await channel.handleWebhook(update(2, 101));
      expect(enhanced).not.toHaveBeenCalled();
      expect(handler).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
      security.addGroup({ groupId: '-10042', channelType: 'telegram', activationMode: 'active', maxMessagesPerMinute: 1 });
      await channel.handleWebhook(update(3, 101));
      await channel.handleWebhook(update(4, 101));
      expect(enhanced).toHaveBeenCalledTimes(1);
      expect(handler).toHaveBeenCalledTimes(1);
    } finally {
      await manager.shutdown();
    }
  });

  it('honours inactive groups before handlers and both public events', async () => {
    getGroupSecurity().addGroup({ groupId: '-10042', channelType: 'telegram', activationMode: 'inactive' });
    const manager = new ChannelManager();
    const channel = new MockChannel({ type: 'telegram' });
    const handler = vi.fn(async () => undefined);
    const event = vi.fn();
    const command = vi.fn();
    manager.registerChannel(channel);
    manager.onMessage(handler);
    manager.on('message', event);
    manager.on('command', command);
    try {
      channel.simulateMessage('/help', groupMessage('/help'));
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(handler).not.toHaveBeenCalled();
      expect(event).not.toHaveBeenCalled();
      expect(command).not.toHaveBeenCalled();
    } finally {
      await manager.shutdown();
    }
  });
});
