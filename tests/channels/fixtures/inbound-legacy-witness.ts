/** Deterministic historical messages, slash surfaces, adapter filters and file bytes. */
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createHash } from 'node:crypto';
import { DiscordChannel } from '../../../src/channels/discord/client.js';
import { SlackChannel } from '../../../src/channels/slack/client.js';
import { TelegramChannel } from '../../../src/channels/telegram/client.js';
import { CHANNEL_SLASH_SURFACES } from '../../../src/commands/slash/surfaces.js';
import type { BaseChannel, InboundMessage, OutboundMessage } from '../../../src/channels/core.js';
import { registerAIMessageHandler, __resetChannelAIHandlerForTests } from '../../../src/commands/handlers/channel-handlers.js';

assert.notEqual(process.env.CODEBUDDY_INBOUND_AUTONOMY, 'true');
const output = process.argv[2];
assert(output);
const sent: OutboundMessage[] = [];
let dispatches = 0;
const discord = new DiscordChannel({ type: 'discord', enabled: true, token: 'qa-fixture', commands: [{ name: 'help', description: 'Help' }] });
const telegram = new TelegramChannel({ type: 'telegram', enabled: true, token: 'qa:fixture', commands: [{ command: 'help', description: 'Help' }] });
const slack = new SlackChannel({ type: 'slack', enabled: true, token: 'qa-fixture' });
discord.on('message', () => dispatches++);
slack.on('message', () => dispatches++);
await (discord as unknown as { handleMessageCreate(input: unknown): Promise<void> }).handleMessageCreate({ author: { bot: true }, content: '/stop' });
await (slack as unknown as { handleEvent(input: unknown): Promise<void> }).handleEvent({ bot_id: 'unknown', text: '/new' });
let handler: ((message: InboundMessage, channel: BaseChannel) => Promise<void>) | undefined;
await registerAIMessageHandler({ onMessage: (value: typeof handler) => { handler = value; } } as Parameters<typeof registerAIMessageHandler>[0]);
const channel = {
  type: 'slack', getAllowedUsers: () => ['qa-owner'],
  send: async (message: OutboundMessage) => { sent.push(message); return { success: true, timestamp: new Date(0) }; },
} as unknown as BaseChannel;
for (const conversation of ['qa-1', 'qa-2']) {
  await handler!({ id: 'qa-fixed-id', channel: { id: conversation, type: 'slack' }, sender: { id: 'qa-owner' }, content: '/model', contentType: 'text', timestamp: new Date(0), sessionKey: conversation }, channel);
}
__resetChannelAIHandlerForTests();
const home = process.env.HOME!;
const files: Array<{ path: string; sha256: string }> = [];
function scan(directory: string): void {
  for (const entry of readdirSync(directory).sort()) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) scan(path);
    else {
      const text = readFileSync(path, 'utf8').replaceAll(home, '<HOME>');
      files.push({ path: relative(home, path), sha256: createHash('sha256').update(text).digest('hex') });
    }
  }
}
scan(home);
writeFileSync(output, JSON.stringify({ surfaces: CHANNEL_SLASH_SURFACES, discord: discord.getRegisteredCommands(), telegram: telegram.getRegisteredCommands(), botDispatches: dispatches, sent, files }, null, 2) + '\n');
process.exit(0);
