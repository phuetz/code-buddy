import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChannelManager, MockChannel } from '../../src/channels/core.js';

afterEach(() => vi.unstubAllEnvs());

describe('offline delivery through registered channels', () => {
  it('retains the complete outbound envelope until reconnect, without resending successful entries', async () => {
    vi.stubEnv('CODEBUDDY_CHANNEL_OFFLINE_QUEUE', 'true');
    const manager = new ChannelManager();
    const channel = new MockChannel({ type: 'telegram', enabled: true });
    const transport = vi.spyOn(channel, 'send').mockResolvedValue({ success: true, timestamp: new Date() });
    manager.registerChannel(channel);
    const envelope = { channelId: 'chat', content: 'first', replyTo: 'parent', buttons: [{ type: 'callback' as const, text: 'yes', data: '/approve qa' }] };
    expect(await channel.send(envelope)).toMatchObject({ queued: true });
    expect(await manager.send('telegram', { channelId: 'chat', content: 'second' })).toMatchObject({ queued: true });
    expect(transport).not.toHaveBeenCalled();
    await manager.connectAll();
    expect(transport.mock.calls.map(([message]) => message)).toEqual([envelope, { channelId: 'chat', content: 'second' }]);
    channel.emit('connected', 'telegram');
    await Promise.resolve();
    expect(transport).toHaveBeenCalledTimes(2);
    await manager.disconnectAll();
    manager.unregisterChannel('telegram');
  });

  it('rejects previews and queue overflow without dropping an older envelope', async () => {
    vi.stubEnv('CODEBUDDY_CHANNEL_OFFLINE_QUEUE', 'true');
    const manager = new ChannelManager();
    const channel = new MockChannel({ type: 'telegram', enabled: true });
    const transport = vi.spyOn(channel, 'send').mockResolvedValue({ success: true, timestamp: new Date() });
    manager.registerChannel(channel);
    expect(await channel.send({ channelId: 'chat', content: 'preview', ephemeral: true })).toMatchObject({ success: false });
    for (let index = 0; index < 100; index++) await channel.send({ channelId: 'chat', content: String(index) });
    expect(await channel.send({ channelId: 'chat', content: 'overflow' })).toMatchObject({ success: false, error: 'Offline queue is full' });
    await manager.connectAll();
    expect(transport.mock.calls.map(([message]) => message.content)).toEqual(Array.from({ length: 100 }, (_, index) => String(index)));
    manager.unregisterChannel('telegram');
  });

  it('leaves a failed replay and subsequent messages queued for the next reconnect', async () => {
    vi.stubEnv('CODEBUDDY_CHANNEL_OFFLINE_QUEUE', 'true');
    const manager = new ChannelManager();
    const channel = new MockChannel({ type: 'telegram', enabled: true });
    const transport = vi.spyOn(channel, 'send').mockResolvedValueOnce({ success: false, error: 'offline', timestamp: new Date() }).mockResolvedValue({ success: true, timestamp: new Date() });
    manager.registerChannel(channel);
    await channel.send({ channelId: 'chat', content: 'first' });
    await channel.send({ channelId: 'chat', content: 'second' });
    await manager.connectAll();
    expect(transport).toHaveBeenCalledTimes(1);
    await manager.disconnectAll();
    await manager.connectAll();
    expect(transport.mock.calls.map(([message]) => message.content)).toEqual(['first', 'first', 'second']);
    manager.unregisterChannel('telegram');
  });
});
