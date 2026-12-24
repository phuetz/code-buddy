import { expect, it } from 'vitest';
import { runAgentCompletion, streamAgentDeltas, type ServerAgent } from '../../src/server/agent-adapter.js';

it.each([true, false])('waits for the model switch and restoration (stream=%s)', async stream => {
  const order: string[] = [];
  let current = 'original';
  const agent = {
    getCurrentModel: () => current,
    getChatHistory: () => [],
    async setModel(id: string) { await new Promise(resolve => setImmediate(resolve)); current = id; order.push(id); },
    async processUserMessage() { order.push('run'); return []; },
    async *processUserMessageStream() { order.push('run'); yield { type: 'content', content: 'ok' }; },
  } as unknown as ServerAgent;
  if (stream) {
    for await (const chunk of streamAgentDeltas(agent, 'hello', { model: 'requested' })) void chunk;
  } else await runAgentCompletion(agent, 'hello', { model: 'requested' });
  expect(order).toEqual(['requested', 'run', 'original']);
});

const failures = ['switch', 'turn', 'restore', 'persistent'] as const;
it.each(failures.flatMap(failure => [true, false].map(stream => ({ failure, stream }))))(
  'restores after $failure without replacing the first error (stream=$stream)', async ({ failure, stream }) => {
    let current = 'original';
    let broken = true;
    const first = new Error(failure);
    const secondary = new Error('restore failed');
    const seen: string[] = [];
    function run() {
      seen.push(current);
      if (broken && failure !== 'restore') throw first;
    }
    const agent = {
      getCurrentModel: () => current,
      getChatHistory: () => [],
      async setModel(id: string) {
        if (broken && failure === 'persistent' && id === 'original') throw secondary;
        current = id;
        if (broken && id === 'requested' && failure === 'switch') throw first;
        if (broken && id === 'original' && failure === 'turn') throw secondary;
        if (broken && id === 'original' && failure === 'restore') throw first;
      },
      async processUserMessage() { run(); return []; },
      async *processUserMessageStream() { run(); yield { type: 'content', content: 'ok' }; },
    } as unknown as ServerAgent;
    async function request(model?: string) {
      if (stream) {
        for await (const chunk of streamAgentDeltas(agent, 'hello', { model })) void chunk;
      } else await runAgentCompletion(agent, 'hello', { model });
    }
    await expect(request('requested')).rejects.toBe(first);
    if (failure === 'persistent') {
      await expect(request()).rejects.toBe(secondary);
      expect(seen).toEqual(['requested']);
    } else expect(current).toBe('original');
    if (failure === 'switch') expect(seen).toEqual([]);
    broken = false;
    await request();
    expect(seen.at(-1)).toBe('original');
  });

it('recovers immediately when the first restore fails before changing state', async () => {
  let current = 'original';
  let refused = false;
  const first = new Error('turn failed');
  const agent = {
    getCurrentModel: () => current,
    async setModel(id: string) {
      if (!refused && id === 'original') { refused = true; throw new Error('temporarily unavailable'); }
      current = id;
    },
    async processUserMessage() { throw first; },
  } as unknown as ServerAgent;
  await expect(runAgentCompletion(agent, 'hello', { model: 'requested' })).rejects.toBe(first);
  expect(current).toBe('original');
});

it.each([true, false])('accepts explicit turns while the default is unavailable (stream=%s)', async stream => {
  let current = 'original';
  let offline = true;
  const seen: string[] = [];
  const agent = {
    getCurrentModel: () => current,
    getChatHistory: () => [],
    async setModel(id: string) {
      if (offline && id === 'original') throw new Error('default offline');
      if (id === 'missing') throw new Error('selection failed');
      if (id === 'ignored') return;
      current = id;
    },
    async processUserMessage() { seen.push(current); return []; },
    async *processUserMessageStream() { seen.push(current); yield { type: 'content', content: 'ok' }; },
  } as unknown as ServerAgent;
  async function request(model?: string) {
    if (stream) {
      const chunks = [];
      for await (const chunk of streamAgentDeltas(agent, 'hello', { model })) chunks.push(chunk);
      expect(chunks).toEqual(['ok']);
    } else await runAgentCompletion(agent, 'hello', { model });
  }
  await expect(request('temporary')).rejects.toThrow('default offline');
  await request('other');
  await request('other');
  await expect(request('missing')).rejects.toThrow('selection failed');
  await expect(request('ignored')).rejects.toThrow('Requested model was not selected');
  await expect(request()).rejects.toThrow('default offline');
  await expect(request('original')).rejects.toThrow('default offline');
  expect(seen).toEqual(['temporary', 'other', 'other']);
  offline = false;
  await request('selected');
  expect(current).toBe('original');
  await request();
  expect(seen).toEqual(['temporary', 'other', 'other', 'selected', 'original']);
});

it('keeps blocking implicit turns when restoration resolves without switching', async () => {
  let current = 'initial';
  let ignored = false;
  const seen: string[] = [];
  const agent = {
    getCurrentModel: () => current,
    getChatHistory: () => [],
    async setModel(id: string) {
      if (id !== 'initial') current = id;
      else if (!ignored) throw new Error('offline');
    },
    async processUserMessage() { seen.push(current); return []; },
  } as unknown as ServerAgent;
  await expect(runAgentCompletion(agent, 'hello', { model: 'temporary' })).rejects.toThrow('offline');
  ignored = true;
  await expect(runAgentCompletion(agent, 'hello')).rejects.toThrow('Connection model was not restored');
  await runAgentCompletion(agent, 'hello', { model: 'another' });
  await expect(runAgentCompletion(agent, 'hello')).rejects.toThrow('Connection model was not restored');
  expect(seen).toEqual(['temporary', 'another']);
});
