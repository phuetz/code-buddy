/**
 * Discord re-parses mentions when a message is edited: without
 * `allowed_mentions` in the PATCH body, the new content is parsed with the
 * default permissions, whatever the original message allowed. `send()` blocks
 * every ping, so an edit (live preview, final text, deferred interaction reply)
 * must block them too, or quoting `@everyone` notifies the guild.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DiscordChannel } from '../../src/channels/discord/client.js';
import { createChannelStreamEditTarget } from '../../src/channels/stream-edits.js';

type Request = { method: string; url: string; body: Record<string, unknown> };

describe('Discord edits keep mentions off', () => {
  let requests: Request[];
  beforeEach(() => {
    requests = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
      requests.push({
        method: init?.method ?? 'GET',
        url: String(url),
        body: init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : {},
      });
      return new Response(JSON.stringify({ id: '99' }), { status: 200 });
    }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const newChannel = () => new DiscordChannel({ type: 'discord', enabled: true, token: 'x' } as never);

  it('editMessage sends the same allowed_mentions as send()', async () => {
    const channel = newChannel();
    await channel.send({ channelId: '123', content: 'bonjour @everyone' } as never);
    await channel.editMessage('123', '99', 'bonjour @everyone édité');

    const post = requests.find((r) => r.method === 'POST');
    const patch = requests.find((r) => r.method === 'PATCH');
    expect(patch?.url).toMatch(/\/channels\/123\/messages\/99$/);
    expect(patch?.body.content).toBe('bonjour @everyone édité');
    expect(patch?.body.allowed_mentions).toEqual({ parse: [] });
    expect(patch?.body.allowed_mentions).toEqual(post?.body.allowed_mentions);
  });

  it('the live preview editor edits with mentions off', async () => {
    const target = createChannelStreamEditTarget(newChannel(), '123', 'in-1')!;
    await target.edit('99', 'aperçu @everyone <@&42> <@7>');

    const patch = requests.find((r) => r.method === 'PATCH');
    expect(patch?.body.content).toBe('aperçu @everyone <@&42> <@7>');
    expect(patch?.body.allowed_mentions).toEqual({ parse: [] });
  });

  it('editing a deferred interaction reply keeps mentions off', async () => {
    await newChannel().editInteractionResponse('app', 'tok', 'réponse @everyone');

    const patch = requests.find((r) => r.method === 'PATCH');
    expect(patch?.url).toMatch(/\/webhooks\/app\/tok\/messages\/@original$/);
    expect(patch?.body.allowed_mentions).toEqual({ parse: [] });
  });
});
