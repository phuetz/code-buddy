import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PcmQuietWindow, PrivatePipewirePlayer } from '../../scripts/voice-bench/private-pipewire.js';
import { traceVoiceLatency, withVoiceLatencyScope } from '../../src/sensory/voice-latency.js';

function installed(command: string): boolean {
  try { execFileSync(command, ['--version'], { stdio: 'ignore' }); return true; } catch { return false; }
}
const available = process.platform === 'linux' && ['pipewire', 'pw-record', 'pw-play', 'pw-link', 'pw-dump'].every(installed);
function wav(signal: boolean): Buffer {
  const audio = Buffer.alloc(44 + 3200);
  audio.write('RIFF'); audio.writeUInt32LE(audio.length - 8, 4); audio.write('WAVE', 8);
  audio.write('fmt ', 12); audio.writeUInt32LE(16, 16); audio.writeUInt16LE(1, 20);
  audio.writeUInt16LE(1, 22); audio.writeUInt32LE(16000, 24); audio.writeUInt32LE(32000, 28);
  audio.writeUInt16LE(2, 32); audio.writeUInt16LE(16, 34); audio.write('data', 36); audio.writeUInt32LE(3200, 40);
  if (signal) for (let i = 0; i < 1600; i++) audio.writeInt16LE(Math.round(Math.sin(i * 2 * Math.PI * 440 / 16000) * 1000), 44 + i * 2);
  return audio;
}

describe('moniteur PipeWire privé réel', () => {
  it('requires consecutive monitored quiet frames and preserves split samples', () => {
    const quiet = new PcmQuietWindow(3, 50);
    const sound = Buffer.alloc(2); sound.writeInt16LE(100);
    expect(quiet.push(Buffer.alloc(4))).toBe(false);
    expect(quiet.push(sound.subarray(0, 1))).toBe(false);
    expect(quiet.push(sound.subarray(1))).toBe(false);
    expect(quiet.push(Buffer.alloc(4))).toBe(false);
    expect(quiet.push(Buffer.alloc(2))).toBe(true);
  });

  it.skipIf(!available)('observes monitor silence after an interrupted tone', async () => {
    mkdirSync(resolve('_qa'), { recursive: true });
    const root = mkdtempSync(join(resolve('_qa'), 'vp-stop-'));
    let player: PrivatePipewirePlayer | undefined;
    try {
      const audio = wav(true);
      const tone = join(root, 'tone.wav');
      writeFileSync(tone, audio);
      player = await PrivatePipewirePlayer.start(join(root, 'audio'));
      const controller = new AbortController();
      const events: string[] = [];
      const traceFile = join(root, 'events.jsonl');
      const env = { CODEBUDDY_VOICE_LATENCY: 'true', CODEBUDDY_VOICE_LATENCY_JSONL: traceFile };
      await withVoiceLatencyScope({ caseId: 'virtual', pass: 1, variant: 'before', category: 'conversation' }, () =>
        player!.play(tone, { signal: controller.signal,
          onPlaybackObserved: boundary => {
            events.push(`start:${boundary}`);
            traceVoiceLatency('human_during_playback', { turnId: 'turn-1' }, env);
            controller.abort();
          },
          onPlaybackStoppedObserved: boundary => {
            events.push(`stop:${boundary}`);
            traceVoiceLatency('playback_stopped_observed', { turnId: 'turn-1', boundary }, env);
          },
        }));
      expect(events).toEqual(['start:software_loopback', 'stop:software_loopback']);
      const records = readFileSync(traceFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      expect(records).toHaveLength(2);
      expect(records[0]).toMatchObject({ phase: 'human_during_playback', turnId: 'turn-1' });
      expect(records[1]).toMatchObject({ phase: 'playback_stopped_observed', turnId: 'turn-1', boundary: 'software_loopback' });
      expect(records[1].atMs).toBeGreaterThanOrEqual(records[0].atMs);
    } finally { await player?.close(); rmSync(root, { recursive: true, force: true }); }
  }, 20_000);

  it.skipIf(!available)('observes returned signal, rejects silence, and closes every owned process/socket', async () => {
    mkdirSync(resolve('_qa'), { recursive: true });
    const root = mkdtempSync(join(resolve('_qa'), 'vp-'));
    let player: PrivatePipewirePlayer | undefined;
    const audioDir = join(root, 'audio');
    try {
      const tone = join(root, 'tone.wav'), silence = join(root, 'silence.wav');
      writeFileSync(tone, wav(true)); writeFileSync(silence, wav(false));
      player = await PrivatePipewirePlayer.start(audioDir);
      const observations: string[] = [];
      await expect(player.play(silence, { onPlaybackObserved: b => observations.push(b) })).rejects.toThrow();
      expect(observations).toEqual([]);
      expect(await player.play(tone, { onPlaybackObserved: b => observations.push(b) })).toBe(true);
      expect(observations).toEqual(['software_loopback']);
      const graph = JSON.parse(readFileSync(join(audioDir, 'graph.json'), 'utf8'));
      expect(graph.some((o: { type: string }) => o.type.endsWith(':Device'))).toBe(false);
      await player.close(); player = undefined;
      const lifecycle = JSON.parse(readFileSync(join(audioDir, 'lifecycle.json'), 'utf8'));
      expect(lifecycle.allChildrenClosed).toBe(true);
      expect(lifecycle.capturedBytes).toBeGreaterThan(0);
      expect(readdirSync(audioDir).filter(n => n.startsWith('r-'))).toEqual([]);
      expect(existsSync(join(audioDir, 'cb-pw'))).toBe(false);
      if (process.env.CODEBUDDY_PRIVATE_AUDIO_TEST_PROOF) {
        writeFileSync(process.env.CODEBUDDY_PRIVATE_AUDIO_TEST_PROOF, JSON.stringify({ observations, silenceObserved: false, lifecycle, graph }, null, 2));
      }
    } finally { await player?.close(); rmSync(root, { recursive: true, force: true }); }
  }, 20_000);
});
