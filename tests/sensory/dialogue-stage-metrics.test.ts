import { describe, expect, it } from 'vitest';
import { pcm16Signal, summarizeDialogueStages } from '../../scripts/voice-bench/stage-metrics.js';

describe('dialogue bench boundaries', () => {
  it('computes median/p90 and preserves missing sound and failed cases', () => {
    const rows = Array.from({ length: 10 }, (_, i) => ({ ok: true, phraseEndToTextMs: i + 1 }));
    const result = summarizeDialogueStages([...rows, { ok: false, phraseEndToTextMs: 999 }]);
    expect(result.metrics.phraseEndToTextMs).toEqual({ n: 10, missing: 1, median: 5.5, p90: 9 });
    expect(result.metrics.firstDeltaToSoundMs).toEqual({ n: 0, missing: 11, median: null, p90: null });
  });

  it('keeps PCM readiness, player call and observed sound as three separate boundaries', () => {
    const result = summarizeDialogueStages([{ ok: true, firstDeltaToPcmReadyMs: 20,
      firstDeltaToPlayerCallMs: 30, firstDeltaToSoundMs: 50 }]);
    expect(result.metrics.firstDeltaToPcmReadyMs?.median).toBe(20);
    expect(result.metrics.firstDeltaToPlayerCallMs?.median).toBe(30);
    expect(result.metrics.firstDeltaToSoundMs).toEqual({ n: 1, missing: 0, median: 50, p90: 50 });
  });

  it('rejects empty and silent audio, handles padded RIFF chunks', () => {
    expect(() => pcm16Signal(Buffer.alloc(44))).toThrow('Invalid WAV');
    const wav = Buffer.alloc(44 + 8);
    wav.write('RIFF', 0); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVE', 8);
    wav.write('fmt ', 12); wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22); wav.writeUInt32LE(16000, 24); wav.writeUInt16LE(16, 34);
    wav.write('data', 36); wav.writeUInt32LE(8, 40);
    expect(() => pcm16Signal(wav)).toThrow('Silent PCM');
    wav.writeInt16LE(100, 46);
    const junk = Buffer.from([74, 85, 78, 75, 1, 0, 0, 0, 99, 0]);
    const padded = Buffer.concat([wav.subarray(0, 12), junk, wav.subarray(12)]);
    padded.writeUInt32LE(padded.length - 8, 4);
    expect(pcm16Signal(padded)).toEqual({ durationMs: .25, lastSignalMs: .125 });
  });
});
