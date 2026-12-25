/** Explicit software-loopback observation. No implicit microphone or DAC claim. */
import { spawn } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import type { VoiceStepOptions } from './voice-loop.js';

export function isBenchMonitor(source: string): boolean {
  return /^cb-voice-bench-[a-f0-9]+-out\.monitor$/.test(source);
}

export function playbackMonitorSource(env: NodeJS.ProcessEnv): string | undefined {
  if (env.CODEBUDDY_VOICE_HOST_BENCH === 'true') {
    const source = env.CODEBUDDY_VOICE_MONITOR_SOURCE ?? '';
    return isBenchMonitor(source) ? source : undefined;
  }
  const source = env.CODEBUDDY_VOICE_PLAYBACK_MONITOR ?? '';
  return env.CODEBUDDY_VOICE_LOCAL_PRESENCE === 'true'
    && /^[a-zA-Z0-9][a-zA-Z0-9_.-]*\.monitor$/.test(source) ? source : undefined;
}

/** PCM16 mono, with chunk-boundary carry. Counts captured frames, never submitted bytes. */
export class PcmPlaybackObservation {
  private carry = Buffer.alloc(0);
  private started = false;
  private frames = 0;
  push(chunk: Buffer): { first: boolean; playedFrames: number } | undefined {
    const data = Buffer.concat([this.carry, chunk]);
    const length = data.length - data.length % 2;
    this.carry = Buffer.from(data.subarray(length));
    let first = false;
    for (let i = 0; i < length; i += 2) {
      if (!this.started && Math.abs(data.readInt16LE(i)) > 50) { this.started = true; first = true; }
      if (this.started) this.frames++;
    }
    return this.started ? { first, playedFrames: this.frames } : undefined;
  }
}

export function observeBenchPlayback(opts: VoiceStepOptions): () => void {
  const source = playbackMonitorSource(process.env);
  if (!source || opts.signal?.aborted) return () => {};
  const nativeBench = process.env.CODEBUDDY_VOICE_HOST_BENCH === 'true';
  const child = spawn(nativeBench ? 'pw-record' : 'parec', nativeBench
    ? ['--target', source, '--format', 's16', '--rate', '16000', '--channels', '1', '--latency', '10ms',
      '--properties', 'node.dont-fallback=true node.dont-reconnect=true node.dont-move=true', '-']
    : ['--record', '--raw', `--device=${source}`, '--format=s16le',
      '--rate=16000', '--channels=1', '--latency-msec=10'], { stdio: ['ignore', 'pipe', 'ignore'] });
  const observation = new PcmPlaybackObservation();
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    opts.signal?.removeEventListener('abort', close);
    child.stdout?.destroy();
    child.kill('SIGTERM');
  };
  child.stdout?.on('data', (chunk: Buffer) => {
    if (closed) return;
    const result = observation.push(chunk);
    if (!result) return;
    if (result.first) opts.onPlaybackObserved?.('software_loopback');
    opts.onPlaybackClock?.({ playedFrames: result.playedFrames, sampleRate: 16000,
      atMs: performance.now(), boundary: 'software_loopback' });
  });
  child.once('error', close);
  child.once('close', close);
  opts.signal?.addEventListener('abort', close, { once: true });
  return close;
}
