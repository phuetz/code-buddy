/**
 * Discord rejects a message `content` over 2000 characters, and `send()`
 * posted the agent's reply unsplit: a long answer failed, the channel
 * handler then evicted the conversation agent and the user saw nothing.
 * Without `allowed_mentions`, a reply quoting `@everyone` pinged the guild.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DiscordChannel } from '../../src/channels/discord/client.js';

type Posted = { content: string; allowed_mentions?: { parse?: string[] }; message_reference?: unknown };

describe('Discord send', () => {
  let posted: Posted[];
  beforeEach(() => {
    posted = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: { body?: string }) => {
      posted.push(JSON.parse(String(init?.body)) as Posted);
      return new Response(JSON.stringify({ id: String(posted.length) }), { status: 200 });
    }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('splits a reply longer than 2000 characters into several messages, in order', async () => {
    const channel = new DiscordChannel({ type: 'discord', enabled: true, token: 'x' } as never);
    const content = `${'a'.repeat(1500)}\n${'b'.repeat(1500)}\n${'c'.repeat(500)}`;
    const result = await channel.send({ channelId: '42', content, replyTo: '7' } as never);

    expect(result.success).toBe(true);
    expect(posted.length).toBeGreaterThan(1);
    expect(posted.every((p) => p.content.length <= 2000)).toBe(true);
    expect(posted.map((p) => p.content).join('\n')).toBe(content);
    expect(posted[0]?.message_reference).toEqual({ message_id: '7' });
    expect(posted.slice(1).every((p) => p.message_reference === undefined)).toBe(true);
  });

  it('never lets a reply mention @everyone', async () => {
    const channel = new DiscordChannel({ type: 'discord', enabled: true, token: 'x' } as never);
    await channel.send({ channelId: '42', content: 'résumé : @everyone a voté' } as never);
    expect(posted[0]?.allowed_mentions?.parse).toEqual([]);
  });
});
