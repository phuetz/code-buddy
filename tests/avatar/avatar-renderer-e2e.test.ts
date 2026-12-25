import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { AvatarRendererRegistry } from '../../src/avatar/avatar-renderer-registry.js';
import { AvatarRendererSimulator } from '../../src/avatar/avatar-renderer-simulator.js';
import { AvatarEventBus } from '../../src/avatar/avatar-event-bus.js';
import type { AvatarEvent } from '../../src/avatar/avatar-protocol.js';
import { makeVoiceReply } from '../../src/sensory/voice-loop.js';

describe('voice → Gateway → MetaHuman reference renderer → feedback', () => {
  it('reconstructs exact audio and reports a completed renderer cycle to Code Buddy', async () => {
    const previous = process.env.CODEBUDDY_AVATAR_STREAM_AUDIO;
    process.env.CODEBUDDY_AVATAR_STREAM_AUDIO = 'true';
    const dir = mkdtempSync(join(tmpdir(), 'avatar-e2e-'));
    const wavPath = join(dir, 'lisa.wav');
    const wav = Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(140_000, 3)]);
    writeFileSync(wavPath, wav);
    const events: AvatarEvent[] = [];
    try {
      const handler = makeVoiceReply({
        replyFn: async () => 'Voici la réponse incarnée de Lisa.',
        synth: async () => wavPath,
        play: async () => undefined,
        onAvatarEvent: (event) => events.push(event),
      });
      await handler('Lisa, explique-moi cette idée.');

      const simulator = new AvatarRendererSimulator('gpuNode-metahuman');
      const registry = new AvatarRendererRegistry();
      expect(registry.register('ws-gpuNode', simulator.hello()).ok).toBe(true);
      for (const event of events) {
        simulator.consumeGatewayMessage({
          type: 'avatar:event',
          payload: event,
          timestamp: event.timestamp,
        });
      }

      const rendered = simulator.drainCompletedAudio();
      expect(rendered).toHaveLength(1);
      expect(rendered[0]?.audio).toEqual(wav);
      expect(simulator.snapshot().phase).toBe('idle');
      expect(registry.report('ws-gpuNode', simulator.status())).toMatchObject({
        ok: true,
        renderer: {
          rendererId: 'gpuNode-metahuman',
          phase: 'ready',
          connected: true,
          droppedAudioChunks: 0,
        },
      });
    } finally {
      if (previous === undefined) delete process.env.CODEBUDDY_AVATAR_STREAM_AUDIO;
      else process.env.CODEBUDDY_AVATAR_STREAM_AUDIO = previous;
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  });
});


describe('opt-in renderer interruption purge', () => {
  it('discards already assembled audio and late chunks after confirmed interruption', () => {
    const bus = new AvatarEventBus();
    const renderer = new AvatarRendererSimulator();
    const send = (event: Parameters<typeof bus.publish>[0]) => renderer.consumeEvent(bus.publish(event));
    const start = { type: 'avatar.audio.started' as const, turnId: 'turn', streamId: 'stream',
      format: 'wav_stream' as const, encoding: 'base64' as const, source: 'buffered' as const, maxChunkBytes: 100 };
    const chunk = { type: 'avatar.audio.chunk' as const, turnId: 'turn', streamId: 'stream',
      format: 'wav_stream' as const, chunkIndex: 0, data: Buffer.from('RIFF').toString('base64') };
    const end = { type: 'avatar.audio.ended' as const, turnId: 'turn', streamId: 'stream',
      totalBytes: 4, chunks: 1, outcome: 'complete' as const };
    send(start); send(chunk); send(end);
    send({ type: 'avatar.speech.interrupted', turnId: 'turn', reason: 'barge_in', purge: true });
    send(start); send(chunk); send(end);
    expect(renderer.drainCompletedAudio()).toEqual([]);
    expect(renderer.snapshot().cue).toBeUndefined();
  });
});
