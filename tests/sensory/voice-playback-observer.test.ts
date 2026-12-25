import { describe, it, expect } from 'vitest';
import { isBenchMonitor, playbackMonitorSource, PcmPlaybackObservation } from '../../src/sensory/voice-playback-observer.js';
describe('software loopback observation', () => {
  it('requires explicit presence and monitor settings outside the strictly isolated host bench', () => {
    expect(playbackMonitorSource({ CODEBUDDY_VOICE_PLAYBACK_MONITOR: 'lisa-only.monitor' })).toBeUndefined();
    expect(playbackMonitorSource({ CODEBUDDY_VOICE_LOCAL_PRESENCE: 'true' })).toBeUndefined();
    expect(playbackMonitorSource({ CODEBUDDY_VOICE_LOCAL_PRESENCE: 'true',
      CODEBUDDY_VOICE_PLAYBACK_MONITOR: 'lisa-only.monitor' })).toBe('lisa-only.monitor');
    expect(playbackMonitorSource({ CODEBUDDY_VOICE_HOST_BENCH: 'true', CODEBUDDY_VOICE_LOCAL_PRESENCE: 'true',
      CODEBUDDY_VOICE_PLAYBACK_MONITOR: 'lisa-only.monitor' })).toBeUndefined();
    expect(playbackMonitorSource({ CODEBUDDY_VOICE_LOCAL_PRESENCE: 'true',
      CODEBUDDY_VOICE_PLAYBACK_MONITOR: 'default' })).toBeUndefined();
  });
  it('does not mistake silence or an odd byte for a played frame', () => {
    const observer = new PcmPlaybackObservation();
    expect(observer.push(Buffer.alloc(320))).toBeUndefined();
    expect(observer.push(Buffer.from([100]))).toBeUndefined();
    expect(observer.push(Buffer.from([0, 0, 0]))).toEqual({ first: true, playedFrames: 2 });
    expect(observer.push(Buffer.alloc(4))).toEqual({ first: false, playedFrames: 4 });
  });
  it('cannot monitor a protected or default source', () => {
    for (const source of ['default', 'Code Buddy AEC playback', 'echo-cancel-source', 'cb-voice-bench-ff-in.monitor']) {
      expect(isBenchMonitor(source)).toBe(false);
    }
    expect(isBenchMonitor('cb-voice-bench-abc123-out.monitor')).toBe(true);
  });
});
