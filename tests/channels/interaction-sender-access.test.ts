/** Buttons and slash commands obey the same sender rules as text messages. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDMPairing, resetDMPairing } from '../../src/channels/dm-pairing.js';
import { ProFeatures } from '../../src/channels/pro/pro-features.js';
import { DiscordChannel } from '../../src/channels/discord/client.js';
import { SlackChannel } from '../../src/channels/slack/client.js';
import { TelegramChannel } from '../../src/channels/telegram/client.js';

type Config = { allowedUsers?: string[]; allowedChannels?: string[]; adminUsers?: string[]; options?: Record<string, unknown> };
type Act = (channel: never, sender: string, group: boolean, data: string) => Promise<void>;
const call = (channel: unknown, method: string, payload: unknown) =>
  (channel as Record<string, (input: unknown) => Promise<void>>)[method]!(payload);

/** Text messages; the group ones address the bot. */
const texts: Array<[string, (config: Config) => { on: (event: string, listener: () => void) => unknown }, Act]> = [
  ['telegram text', (config) => new TelegramChannel({ type: 'telegram', enabled: true, token: '1:qa', ...config }),
    (channel, sender, group, text) => call(channel, 'handleMessage', {
      message_id: 1, date: 1, from: { id: Number(sender), first_name: 'QA' },
      chat: { id: group ? -100 : Number(sender), type: group ? 'supergroup' : 'private' }, text,
    })],
  ['discord text', (config) => new DiscordChannel({ type: 'discord', enabled: true, token: 'qa', ...config }),
    (channel, sender, group, text) => call(channel, 'handleMessageCreate', {
      id: 'm', channel_id: 'chan', ...(group ? { guild_id: 'g' } : {}), author: { id: sender, username: `u${sender}` },
      content: text, timestamp: '2026-01-01T00:00:00.000Z', attachments: [], embeds: [], mentions: [],
    })],
  ['slack text', (config) => new SlackChannel({ type: 'slack', enabled: true, token: 'qa', ...config }),
    (channel, sender, group, text) => call(channel, 'handleEvent', {
      type: 'message', channel: group ? 'C1' : 'D1', channel_type: group ? 'channel' : 'im', user: sender, text, ts: '1.1',
    })],
];

const surfaces: Array<[string, (config: Config) => { on: (event: string, listener: () => void) => unknown }, Act]> = [
  ['telegram button', (config) => new TelegramChannel({ type: 'telegram', enabled: true, token: '1:qa', ...config }),
    (channel, sender, group, data) => call(channel, 'handleCallbackQuery', {
      id: 'cb', from: { id: Number(sender), first_name: 'QA' },
      message: { message_id: 1, chat: { id: group ? -100 : Number(sender), type: group ? 'supergroup' : 'private' } }, data,
    })],
  ['discord slash command', (config) => new DiscordChannel({ type: 'discord', enabled: true, token: 'qa', ...config }),
    (channel, sender, group, data) => call(channel, 'handleInteraction', {
      type: 2, id: 'i', token: 't', channel_id: 'chan', ...(group ? { guild_id: 'g' } : {}),
      user: { id: sender, username: `u${sender}` },
      data: { name: data.slice(1).split(' ')[0], options: [{ value: data.split(' ').slice(1).join(' ') }] },
    })],
  ['discord button', (config) => new DiscordChannel({ type: 'discord', enabled: true, token: 'qa', ...config }),
    (channel, sender, group, data) => call(channel, 'handleInteraction', {
      type: 3, id: 'i', token: 't', channel_id: 'chan', ...(group ? { guild_id: 'g' } : {}),
      user: { id: sender, username: `u${sender}` }, data: { custom_id: data },
    })],
  ['slack slash command', (config) => new SlackChannel({ type: 'slack', enabled: true, token: 'qa', ...config }),
    (channel, sender, group, data) => call(channel, 'handleSlashCommand', {
      command: data.split(' ')[0], text: data.split(' ').slice(1).join(' '),
      channel_id: group ? 'C1' : 'D1', user_id: sender, user_name: `u${sender}`,
    })],
  ['slack button', (config) => new SlackChannel({ type: 'slack', enabled: true, token: 'qa', ...config }),
    (channel, sender, group, data) => call(channel, 'handleInteraction', {
      type: 'block_actions', channel: { id: group ? 'C1' : 'D1' },
      user: { id: sender, username: `u${sender}`, name: 'QA' }, actions: [{ action_id: 'a', value: data }],
    })],
];

describe.each(surfaces)('%s', (name, create, act) => {
  const type = name.split(' ')[0] as 'telegram' | 'discord' | 'slack';
  const received = vi.fn();
  const open = (config: Config) => {
    const channel = create(config);
    channel.on('message', received);
    channel.on('command', received);
    return channel as never;
  };

  beforeEach(() => {
    received.mockClear();
    resetDMPairing();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"ok":true,"result":true}', { status: 200 })));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    resetDMPairing();
  });

  it.each([false, true])('ignores an unknown sender (group=%s)', async (group) => {
    await act(open({}), '666', group, '/goal do something');
    await act(open({ allowedUsers: ['42'] }), '666', group, '/goal do something');
    expect(received).not.toHaveBeenCalled();
  });
  it('ignores an unknown sender when pairing is turned off', async () => {
    vi.stubEnv('DM_PAIRING_ENABLED', 'false');
    resetDMPairing();
    await act(open({}), '666', true, '/goal do something');
    expect(received).not.toHaveBeenCalled();
  });
  it('ignores a channel outside allowedChannels', async () => {
    await act(open({ allowedUsers: ['42'], allowedChannels: ['elsewhere'] }), '42', true, '/goal do something');
    expect(received).not.toHaveBeenCalled();
  });
  it.each([false, true])('accepts a listed sender (group=%s)', async (group) => {
    await act(open({ allowedUsers: ['42'] }), '42', group, '/goal do something');
    expect(received).toHaveBeenCalled();
  });
  it('accepts a paired sender', async () => {
    await getDMPairing().approveDirectly(type, '42', 'test');
    await act(open({}), '42', false, '/goal do something');
    expect(received).toHaveBeenCalled();
  });
  it('accepts a paired sender in a group after a restart', async () => {
    await getDMPairing().approveDirectly(type, '42', 'test');
    resetDMPairing();
    await act(open({}), '666', true, '/goal do something');
    expect(received).not.toHaveBeenCalled();
    resetDMPairing();
    await act(open({}), '42', true, '/goal do something');
    expect(received).toHaveBeenCalled();
  });
  it.runIf(type === 'discord')('accepts a sender listed by name in a direct message', async () => {
    await act(open({ allowedUsers: ['@u42'] }), '42', false, '/goal do something');
    expect(received).toHaveBeenCalled();
  });
  it.each([[{}], [{ allowedUsers: ['42'] }]])('lets a named approval owner answer an approval, and nothing else %j', async (config) => {
    const channel = open({ ...config, options: { approvalOwners: ['77'] } });
    await act(channel, '77', true, '/goal do something');
    expect(received).not.toHaveBeenCalled();
    await act(channel, '77', true, '/approve approval-1');
    expect(received).toHaveBeenCalled();
  });
});

describe.each(texts)('%s', (name, create, act) => {
  const type = name.split(' ')[0] as 'telegram' | 'discord' | 'slack';
  const received = vi.fn();
  const open = (config: Config = {}) => {
    const channel = create(config);
    channel.on('message', received);
    return channel as never;
  };
  beforeEach(() => {
    received.mockClear();
    resetDMPairing();
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{"ok":true,"result":true}', { status: 200 })));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    resetDMPairing();
  });

  it.each([false, true])('is accepted from a paired sender after a restart (group=%s)', async (group) => {
    await getDMPairing().approveDirectly(type, '42', 'test');
    resetDMPairing();
    await act(open(), '666', true, 'hello there');
    expect(received).not.toHaveBeenCalled();
    resetDMPairing();
    await act(open(), '42', group, 'hello there');
    expect(received).toHaveBeenCalledOnce();
  });
  it('is ignored in a group from a paired sender who was then blocked, or left out of the list', async () => {
    await getDMPairing().approveDirectly(type, '42', 'test');
    await act(open({ allowedUsers: ['7'] }), '42', true, 'hello there');
    vi.spyOn(getDMPairing(), 'isBlocked').mockReturnValue(true);
    await act(open(), '42', true, 'hello there');
    expect(received).not.toHaveBeenCalled();
  });
});

describe('telegram pro buttons', () => {
  const setup = (config: Config) => {
    const channel = new TelegramChannel({ type: 'telegram', enabled: true, token: '1:qa', ...config });
    const run = channel.runTracker.startRun('session', 'secret objective', { chatId: 'chat', userId: '42' });
    return { channel, run };
  };
  const press = (channel: TelegramChannel, sender: number, data: string) => call(channel, 'handleCallbackQuery', {
    id: 'cb', from: { id: sender, first_name: 'QA' }, message: { message_id: 1, chat: { id: -100, type: 'supergroup' } }, data,
  });
  beforeEach(() => vi.stubGlobal('fetch', vi.fn(async () => new Response('{"ok":true,"result":true}', { status: 200 }))));
  afterEach(() => vi.unstubAllGlobals());

  it('do nothing for a group member who is not allowed', async () => {
    const { channel, run } = setup({ allowedUsers: ['42'] });
    const command = vi.fn();
    channel.on('command', command);
    await press(channel, 666, `rr_${run.id}`);
    expect(command).not.toHaveBeenCalled();
    await press(channel, 42, `rr_${run.id}`);
    expect(command).toHaveBeenCalledWith(expect.objectContaining({ commandName: 'agent_task', content: 'secret objective' }));
  });

  it('let an approval owner answer when scopes are configured, and nothing else', async () => {
    const channel = new TelegramChannel({
      type: 'telegram', enabled: true, token: '1:qa', allowedUsers: ['42'], options: { approvalOwners: ['77'] },
      scopedAuth: { defaultScopes: ['read-only'], adminScopes: ['deploy'], secretHandles: [] },
    });
    const received = vi.fn();
    channel.on('message', received);
    // An allowed user without the scope: said here, not left to the default of the scope manager.
    vi.spyOn(channel.scopedAuth, 'checkScope').mockImplementation((user) => ({ allowed: user !== '42' }) as never);
    await press(channel, 77, '/goal do something');
    await press(channel, 42, '/approve approval-1');
    expect(received).not.toHaveBeenCalled();
    await press(channel, 77, '/approve approval-1');
    expect(received).toHaveBeenCalledOnce();
  });

  it('use a scope manager opened before the features', async () => {
    const pro = new ProFeatures();
    pro.scopedAuth.grantTemporaryFullAccess('1', 60_000, 'test');
    expect(pro.enhancedCommands.handleYolo('chat', '1', '5').text).toMatch(/activated/);
    expect(pro.enhancedCommands.handleYolo('chat', '42', '5').text).toMatch(/Permission denied/);
    const run = pro.runTracker.startRun('session', 'objective');
    expect((await pro.runCommands.handleRollback(run.id, '42', 'chat')).text).toMatch(/Permission denied/);
    pro.destroy();
  });

  it('check scopes from the first call when admins are configured', async () => {
    const { channel, run } = setup({ allowedUsers: ['42', '1'], adminUsers: ['1'] });
    expect((await channel.runCommands.handleRollback(run.id, '42', 'chat')).text).toMatch(/Permission denied/);
    expect((await channel.runCommands.handleRollback(run.id, '1', 'chat')).needsConfirm).toBe(true);
    expect(channel.enhancedCommands.handleYolo('chat', '42', '5').text).toMatch(/Permission denied/);
    expect(channel.scopedAuth.checkScope('42', 'deploy').allowed).toBe(false);
    expect(channel.enhancedCommands.handleYolo('chat', '1', '5').text).toMatch(/activated/);
    channel.enhancedCommands.destroy();
  });
});
