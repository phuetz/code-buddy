import { describe, it, expect, vi } from 'vitest';
import * as latency from '../../src/sensory/voice-latency.js';
import { createPlaybackDucker, duckVoicePlayback } from '../../src/sensory/voice-playback-duck.js';
import { beginSpeaking, interruptSpeaking, isSpeaking, withSpeakingGuard, _resetVoiceActivityForTests } from '../../src/sensory/voice-activity.js';

describe('staged interruption', () => {
  it('does not label a volume restoration as a cancelled interruption decision', () => {
    vi.stubEnv('CODEBUDDY_VOICE_BARGE_STAGED', 'true');
    const trace = vi.spyOn(latency, 'traceVoiceLatency');
    try {
      duckVoicePlayback(false);
      expect(trace).not.toHaveBeenCalledWith('barge_cancel');
    } finally { trace.mockRestore(); vi.unstubAllEnvs(); }
  });
  it('changes only its child stream and restores its exact original channels', async () => {
    const calls: string[][] = [];
    const run = async (args: string[]) => {
      calls.push(args);
      return JSON.stringify([
        { index: 1, properties: { 'application.process.id': '999' }, volume: { mono: { value: 65536 } } },
        { index: 2, properties: { 'application.process.id': '123' }, volume: { left: { value: 40000 }, right: { value: 50000 } } },
      ]);
    };
    const player = createPlaybackDucker(123, run);
    await player.setGain(.25); await player.setGain(1);
    expect(calls.filter(c => c[0] === 'set-sink-input-volume')).toEqual([
      ['set-sink-input-volume', '2', '10000', '12500'],
      ['set-sink-input-volume', '2', '40000', '50000'],
    ]);
    player.close(); await player.setGain(.25);
    expect(calls).toHaveLength(4);
  });

  it('never falls back to a default mixer when its child has no Pulse stream', async () => {
    const run = vi.fn(async () => '[]');
    await createPlaybackDucker(123, run).setGain(.25);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run).toHaveBeenCalledWith(['--format=json', 'list', 'sink-inputs']);
  });

  it('purges queued audio and retains the 1200 ms echo tail', async () => {
    vi.stubEnv('CODEBUDDY_VOICE_BARGE_STAGED', 'true');
    _resetVoiceActivityForTests();
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    const stale = vi.fn(async () => {});
    try {
      const first = withSpeakingGuard(() => gate);
      await Promise.resolve();
      const second = withSpeakingGuard(stale);
      interruptSpeaking(1000);
      expect(isSpeaking(2199)).toBe(true);
      expect(isSpeaking(2200)).toBe(false);
      release(); await first; await second;
      expect(stale).not.toHaveBeenCalled();
    } finally { release(); vi.unstubAllEnvs(); _resetVoiceActivityForTests(); }
  });

  it('keeps legacy immediate reopening with the flag absent', () => {
    vi.stubEnv('CODEBUDDY_VOICE_BARGE_STAGED', 'false');
    try { beginSpeaking(900); interruptSpeaking(1000); expect(isSpeaking(1000)).toBe(false); }
    finally { vi.unstubAllEnvs(); _resetVoiceActivityForTests(); }
  });
});
