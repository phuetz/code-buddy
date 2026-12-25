import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InboundRobotGuard, signInboundRobotEvent, type InboundRobotEvent } from '../../src/channels/inbound-robot-guard.js';

describe('authenticated internal robot intake', () => {
  let directory: string;
  let now: number;
  const keys = new Map([['qa-a', Buffer.alloc(32, 1)], ['qa-b', Buffer.alloc(32, 2)]]);
  const enabled = { CODEBUDDY_INBOUND_AUTONOMY: 'true' };
  const event = (patch: Partial<InboundRobotEvent> = {}) => ({
    from: 'qa-a', to: 'qa-b', conversation: 'conversation-1', eventId: 'event-1', hop: 1,
    issuedAt: now, body: 'robot request', ...patch,
  });
  const signed = (patch: Partial<InboundRobotEvent> = {}) => {
    const value = event(patch);
    return signInboundRobotEvent(value, keys.get(value.from) ?? Buffer.alloc(32, 3));
  };
  const guard = (ownId = 'qa-b', env = enabled) => new InboundRobotGuard({
    ownId, trustedKeys: keys, statePath: join(directory, 'guard.json'), env, now: () => now,
  });

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'inbound-guard-'));
    now = 1_000_000;
  });
  afterEach(async () => { await rm(directory, { recursive: true }); });

  it('commits only five calls per pair/conversation across instances and reversed direction', async () => {
    const llm = vi.fn(async () => 'answer');
    for (let i = 0; i < 5; i++) {
      const from = i % 2 ? 'qa-b' : 'qa-a';
      const to = i % 2 ? 'qa-a' : 'qa-b';
      expect((await guard(to).dispatch(signed({ from, to, body: `body-${i}`, eventId: `id-${i}` }), llm)).accepted).toBe(true);
    }
    expect(await guard().dispatch(signed({ body: 'sixth', eventId: 'sixth' }), llm)).toEqual({ accepted: false, reason: 'budget' });
    expect(llm).toHaveBeenCalledTimes(5);
    expect((await guard().dispatch(signed({ conversation: 'conversation-2' }), llm)).accepted).toBe(true);
    expect(llm).toHaveBeenCalledTimes(6);
    if (process.platform !== 'win32') {
      expect((await stat(join(directory, 'guard.json'))).mode & 0o777).toBe(0o600);
    }
    const raw = await readFile(join(directory, 'guard.json'), 'utf8');
    expect(raw).not.toContain('robot request');
    expect(raw).not.toContain('qa-a');
  });

  it('serializes concurrent reservations before the provider callback', async () => {
    const llm = vi.fn(async () => 'answer');
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) =>
      guard().dispatch(signed({ eventId: `id-${i}`, body: `content-${i}` }), llm)));
    expect(results.filter((r) => r.accepted)).toHaveLength(5);
    expect(llm).toHaveBeenCalledTimes(5);
  });

  it('rejects own echoes, unknown bots, signed over-hop, malformed and forged metadata before LLM', async () => {
    const llm = vi.fn();
    const valid = signed();
    const invalid: unknown[] = [
      signed({ from: 'qa-b' }), signed({ from: 'unknown' }), signed({ hop: 4 }),
      { ...valid, hop: 'unreadable' }, { ...valid, hop: 2 }, { ...valid, hop: undefined },
      { ...valid, body: 'changed after signing' }, { ...valid, conversation: 'other' },
      { ...valid, signature: 'no' }, signed({ hop: -1 }), signed({ issuedAt: now + 1 }),
      signed({ issuedAt: now - 60_000 }), { body: 'hop=1 from=qa-a' }, null,
    ];
    for (const input of invalid) expect((await guard().dispatch(input, llm)).accepted).toBe(false);
    expect(llm).not.toHaveBeenCalled();
    await expect(stat(join(directory, 'guard.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('persists echo TTL and does not treat identical human text in other conversations as echo', async () => {
    const llm = vi.fn(async () => 'answer');
    expect((await guard().dispatch(signed(), llm)).accepted).toBe(true);
    now += 60_000;
    expect(await guard('qa-a').dispatch(signed({ from: 'qa-b', to: 'qa-a', eventId: 'reply' }), llm)).toEqual({ accepted: false, reason: 'echo' });
    expect((await guard().dispatch(signed({ conversation: 'conversation-2' }), llm)).accepted).toBe(true);
    now += 240_000;
    expect((await guard().dispatch(signed({ eventId: 'after-ttl' }), llm)).accepted).toBe(true);
    expect(llm).toHaveBeenCalledTimes(3);
  });

  it('retains the reservation on failure and refuses corrupt state and clock rollback', async () => {
    const llm = vi.fn(async () => { throw new Error('provider 500 after start'); });
    await expect(guard().dispatch(signed(), llm)).rejects.toThrow('provider 500');
    expect((await guard().dispatch(signed(), llm)).accepted).toBe(false);
    now--;
    expect(await guard().dispatch(signed({ body: 'other', eventId: 'other' }), llm)).toEqual({ accepted: false, reason: 'clock-regression' });
    await writeFile(join(directory, 'guard.json'), '{"version":1,"reservations":[]}');
    expect((await guard().dispatch(signed(), llm)).accepted).toBe(false);
    await writeFile(join(directory, 'guard.json'), 'broken json');
    expect((await guard().dispatch(signed(), llm)).accepted).toBe(false);
    expect(llm).toHaveBeenCalledTimes(1);
  });

  it('refuses a pre-existing lock without deleting it or granting new credit', async () => {
    const llm = vi.fn();
    const lock = join(directory, 'guard.json.lock');
    await writeFile(lock, 'foreign or interrupted reservation');
    expect(await guard().dispatch(signed(), llm)).toEqual({ accepted: false, reason: 'storage-unavailable' });
    expect(await readFile(lock, 'utf8')).toBe('foreign or interrupted reservation');
    expect(llm).not.toHaveBeenCalled();
  });

  it.each([undefined, '', 'false', 'invalid'])('creates no file and invokes nothing with option %s', async (option) => {
    const llm = vi.fn();
    expect(await guard('qa-b', { CODEBUDDY_INBOUND_AUTONOMY: option } as typeof enabled).dispatch(signed(), llm))
      .toEqual({ accepted: false, reason: 'disabled' });
    expect(llm).not.toHaveBeenCalled();
    await expect(stat(join(directory, 'guard.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
