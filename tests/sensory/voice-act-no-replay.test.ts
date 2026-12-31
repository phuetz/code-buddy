import { describe, it, expect, vi } from 'vitest';
import { makeVoiceReply } from '../../src/sensory/voice-loop.js';
describe('ACT single execution', () => {
  it('does not execute the action again when streamed PCM cannot be played', async () => {
    const blocking = vi.fn(async () => 'Action exécutée une deuxième fois.');
    const handler = makeVoiceReply({ replyFn: blocking, avatarEnabled: false,
      streamFn: async function* (_text, opts) {
        opts?.onShortFirstReady?.({ maxSentences: 2, noAgentReplay: true });
        yield 'Il reste trois fichiers. ';
      }, synth: async () => '/synthetic.wav', play: async () => false,
    });
    await handler('Combien de fichiers ?');
    expect(blocking).not.toHaveBeenCalled();
  });
});
