import { afterEach, describe, expect, it, vi } from 'vitest';
import { DiscordChannel } from '../../src/channels/discord/client.js';
import { SlackChannel } from '../../src/channels/slack/client.js';
import { TelegramChannel } from '../../src/channels/telegram/client.js';
import { inboundControlSlashSpecs } from '../../src/commands/slash/surfaces.js';

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe('opt-in inbound control adapter surfaces', () => {
  it.each([undefined, '', 'false', 'invalid', 'true'])('registers control commands only with flag %s', (flag) => {
    vi.stubEnv('CODEBUDDY_INBOUND_AUTONOMY', flag);
    const telegram = new TelegramChannel({ type: 'telegram', enabled: true, token: 'qa:fixture', commands: [{ command: 'help', description: 'Help' }] });
    const discord = new DiscordChannel({ type: 'discord', enabled: true, token: 'qa-fixture', commands: [{ name: 'help', description: 'Help' }] });
    const expected = flag === 'true' ? ['help', 'stop', 'new'] : ['help'];
    expect(telegram.getRegisteredCommands()).toEqual(expected);
    expect(discord.getRegisteredCommands()).toEqual(expected);
    expect(inboundControlSlashSpecs().map((item) => item.name)).toEqual(flag === 'true' ? ['stop', 'new'] : []);
  });

  it('continues refusing all Discord and Slack bot events before dispatch', async () => {
    vi.stubEnv('CODEBUDDY_INBOUND_AUTONOMY', 'true');
    const discord = new DiscordChannel({ type: 'discord', enabled: true, token: 'qa-fixture' });
    const slack = new SlackChannel({ type: 'slack', enabled: true, token: 'qa-fixture' });
    const inbound = vi.fn();
    discord.on('message', inbound);
    slack.on('message', inbound);
    await (discord as unknown as { handleMessageCreate(input: unknown): Promise<void> }).handleMessageCreate({ author: { bot: true }, content: '/stop' });
    await (slack as unknown as { handleEvent(input: unknown): Promise<void> }).handleEvent({ bot_id: 'unknown', text: '/new' });
    await (slack as unknown as { handleEvent(input: unknown): Promise<void> }).handleEvent({ app_id: 'own', text: '/stop' });
    expect(inbound).not.toHaveBeenCalled();
  });

  it('forwards Discord native controls to the same authenticated message handler', async () => {
    vi.stubEnv('CODEBUDDY_INBOUND_AUTONOMY', 'true');
    const discord = new DiscordChannel({ type: 'discord', enabled: true, token: 'qa-fixture', allowedUsers: ['qa-owner'] });
    const inbound = vi.fn();
    discord.on('message', inbound);
    vi.spyOn(discord as unknown as { respondToInteraction(...args: unknown[]): Promise<void> }, 'respondToInteraction').mockResolvedValue();
    await (discord as unknown as { handleInteraction(input: unknown): Promise<void> }).handleInteraction({
      type: 2, id: 'qa-id', token: 'qa-fixture', channel_id: 'qa-channel',
      user: { id: 'qa-owner', username: 'qa-owner' }, data: { name: 'stop' },
    });
    expect(inbound).toHaveBeenCalledWith(expect.objectContaining({ content: '/stop' }));
  });

  it('forwards Slack native controls, preserving the sender identity for the owner gate', async () => {
    vi.stubEnv('CODEBUDDY_INBOUND_AUTONOMY', 'true');
    const slack = new SlackChannel({ type: 'slack', enabled: true, token: 'qa-fixture', allowedUsers: ['qa-owner'] });
    const inbound = vi.fn();
    slack.on('message', inbound);
    await (slack as unknown as { handleSlashCommand(input: unknown): Promise<void> }).handleSlashCommand({
      command: '/new', text: '', channel_id: 'qa-channel', user_id: 'qa-owner', user_name: 'qa-owner',
    });
    expect(inbound).toHaveBeenCalledWith(expect.objectContaining({ content: '/new', sender: expect.objectContaining({ id: 'qa-owner' }) }));
  });
});
