/** Two people on one WebChat: real server, real sockets, no shared exchange. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { resetDMPairing } from '../../src/channels/dm-pairing.js';
import { WebChatChannel, type WebChatConfig } from '../../src/channels/webchat/index.js';

type Frame = { type: string; content?: string; messages?: Array<{ content: string }> };

describe('WebChat conversations', () => {
  let channel: WebChatChannel;
  let base: string;
  const sockets: WebSocket[] = [];

  const start = async (config: Partial<WebChatConfig> = {}) => {
    channel = new WebChatChannel({ type: 'webchat', enabled: true, port: 0, ...config });
    // The agent: answers each person on their own channel.
    channel.on('message', (message) => {
      void channel.send({ channelId: message.channel.id, content: `answer to: ${message.content}` });
    });
    await channel.connect();
    base = `127.0.0.1:${(channel.getStatus().info as { port: number }).port}`;
  };
  const join = async (options: { conversation?: string; auth?: object } = {}) => {
    const ws = new WebSocket(`ws://${base}/${options.conversation ? `?conversation=${options.conversation}` : ''}`);
    sockets.push(ws);
    const frames: Frame[] = [];
    ws.on('message', (data) => frames.push(JSON.parse(String(data)) as Frame));
    await new Promise((done) => ws.once('open', done));
    if (options.auth) ws.send(JSON.stringify({ type: 'auth', ...options.auth }));
    await vi.waitFor(() => expect(frames.length).toBeGreaterThan(0));
    return { frames, say: (frame: object) => ws.send(JSON.stringify(frame)), text: () => JSON.stringify(frames) };
  };

  beforeEach(() => {
    vi.stubEnv('DM_PAIRING_ENABLED', 'false');
    resetDMPairing();
  });
  afterEach(async () => {
    for (const ws of sockets.splice(0)) ws.terminate();
    await channel.disconnect();
    vi.unstubAllEnvs();
    resetDMPairing();
  });

  it('shows nothing of an exchange to another person, live or later', async () => {
    await start();
    const alice = await join();
    const bob = await join();
    alice.say({ type: 'message', content: 'alice-private' });
    await vi.waitFor(() => expect(alice.text()).toContain('answer to: alice-private'));
    const late = await join();
    for (const other of [bob, late]) {
      other.say({ type: 'history' });
      await vi.waitFor(() => expect(other.frames.some((frame) => frame.type === 'history')).toBe(true));
      expect(other.text()).not.toContain('alice-private');
    }
    expect(await (await fetch(`http://${base}/api/history`)).text()).not.toContain('alice-private');
  });

  it('gives a page its own exchange back after a reload, and broadcasts to all', async () => {
    await start();
    const conversation = 'a1'.repeat(16);
    const alice = await join({ conversation });
    alice.say({ type: 'message', content: 'alice-private' });
    await vi.waitFor(() => expect(alice.text()).toContain('answer to: alice-private'));
    await channel.send({ channelId: '*', content: 'maintenance tonight' });
    const reloaded = await join({ conversation });
    await vi.waitFor(() => expect(reloaded.frames.find((frame) => frame.type === 'history')?.messages?.map((item) => item.content))
      .toEqual(['alice-private', 'answer to: alice-private', 'maintenance tonight']));
    expect(reloaded.text()).not.toContain(conversation);
    const bob = await join();
    await vi.waitFor(() => expect(bob.text()).toContain('maintenance tonight'));
  });

  it('refuses a person outside allowedUsers before the welcome and the broadcasts', async () => {
    await start({ authToken: 'shared-token', allowedUsers: ['alice'] });
    await channel.send({ channelId: '*', content: 'team notice' });
    const bob = await join({ auth: { token: 'shared-token', user: { id: 'bob' } } });
    expect(bob.text()).toContain('not allowed');
    expect(bob.text()).not.toContain('team notice');
    expect(channel.getClientCount()).toBe(0);
    const alice = await join({ auth: { token: 'shared-token', user: { id: 'alice' } } });
    await vi.waitFor(() => expect(alice.text()).toContain('team notice'));
  });

  it('does not let an anonymous page choose its sender id', async () => {
    await start();
    const senders: string[] = [];
    channel.on('message', (message) => senders.push(message.sender.id));
    const page = await join({ auth: { user: { id: 'owner', displayName: 'Me' } } });
    page.say({ type: 'message', content: 'hello' });
    await vi.waitFor(() => expect(senders).toHaveLength(1));
    expect(senders[0]).not.toBe('owner');
  });

  it('keeps an unlisted visitor out of the broadcasts when there is no token', async () => {
    await start({ allowedUsers: ['alice'] });
    await channel.send({ channelId: '*', content: 'team notice' });
    const visitor = await join();
    expect(visitor.text()).toContain('not allowed');
    await channel.send({ channelId: '*', content: 'second notice' });
    visitor.say({ type: 'history' });
    visitor.say({ type: 'typing' });
    visitor.say({ type: 'message', content: 'hello' });
    await vi.waitFor(() => expect(visitor.frames.length).toBeGreaterThan(2));
    expect(visitor.text()).not.toMatch(/notice/);
    expect(channel.getClientCount()).toBe(0);
  });

  it('forgets the closed pages when it stops', async () => {
    await start();
    const page = await join();
    page.say({ type: 'message', content: 'hello' });
    await vi.waitFor(() => expect(page.text()).toContain('answer to: hello'));
    const closed = (channel as unknown as { closedConversations: Map<string, string> }).closedConversations;
    sockets.at(-1)!.close();
    await vi.waitFor(() => expect(closed.size).toBe(1));
    await channel.disconnect();
    expect(closed.size).toBe(0);
  });

  it.each([['without a name', undefined], ['refused', { token: 'secret', user: { id: 'bob' } }]])('stops while a visitor %s is still connected', async (_label, auth) => {
    await start({ authToken: 'secret', allowedUsers: ['alice'] });
    const ws = new WebSocket(`ws://${base}/`);
    sockets.push(ws);
    await new Promise((done) => ws.once('open', done));
    if (auth) {
      const refused = new Promise((done) => ws.once('message', done));
      ws.send(JSON.stringify({ type: 'auth', ...auth }));
      await refused;
    }
    const closed = new Promise<number>((done) => ws.once('close', done));
    await channel.disconnect();
    expect(await closed).toBe(1000);
  }, 5000);

  it('gives a reloaded page the answer that was on its way', async () => {
    channel = new WebChatChannel({ type: 'webchat', enabled: true, port: 0 });
    const askers: string[] = [];
    channel.on('message', (message) => askers.push(message.channel.id));
    await channel.connect();
    base = `127.0.0.1:${(channel.getStatus().info as { port: number }).port}`;
    const conversation = 'b2'.repeat(16);
    (await join({ conversation })).say({ type: 'message', content: 'slow question' });
    await vi.waitFor(() => expect(askers).toHaveLength(1));
    sockets.at(-1)!.close();
    await vi.waitFor(() => expect(channel.getClientCount()).toBe(0));
    await channel.send({ channelId: askers[0]!, content: 'first part' });
    const bob = await join();
    const reloaded = await join({ conversation });
    expect((await channel.send({ channelId: askers[0]!, content: 'second part' })).success).toBe(true);
    await vi.waitFor(() => expect(reloaded.text()).toContain('second part'));
    expect(reloaded.text()).toContain('first part');
    expect(bob.text()).not.toMatch(/part/);
    expect(await (await fetch(`http://${base}/api/history?conversation=${conversation}`)).text()).toContain('second part');
  });
});
