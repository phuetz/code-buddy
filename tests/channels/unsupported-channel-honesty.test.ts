import { describe, expect, it } from 'vitest';
import { instantiateChannel } from '../../src/commands/handlers/channel-handlers.js';

describe('unsupported channels', () => {
  it.each(['synology-chat'])('rejects %s instead of creating a mock', async (type) => {
    await expect(instantiateChannel({ type, enabled: true })).rejects.toThrow(/unsupported channel type/i);
  });
});

it.each(['irc', 'feishu'])('lot A instantiates real %s transport', async (type) => {
  const channel = await instantiateChannel({ type, enabled: true, options: { server: '127.0.0.1', nick: 'buddy', channels: ['#qa'], appId: 'qa' } });
  expect(channel?.constructor.name).toBe(type === 'irc' ? 'IRCChannel' : 'FeishuChannel');
});
