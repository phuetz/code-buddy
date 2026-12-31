import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const exists = vi.hoisted(() => vi.fn(async (_command: string) => true));
vi.mock('../../src/utils/command-exists.js', () => ({ commandExists: exists }));
import { __voiceAudioPlayerTest } from '../../src/sensory/voice-loop.js';

describe('host bench playback isolation', () => {
  beforeEach(() => {
    exists.mockReset().mockResolvedValue(true);
    vi.stubEnv('CODEBUDDY_VOICE_BARGE_STAGED', undefined);
    vi.stubEnv('CODEBUDDY_VOICE_HOST_BENCH', 'true');
    vi.stubEnv('PULSE_SINK', 'cb-voice-bench-abcd-out');
    vi.stubEnv('CODEBUDDY_VOICE_MONITOR_SOURCE', 'cb-voice-bench-abcd-out.monitor');
  });
  afterEach(() => vi.unstubAllEnvs());
  it('never falls back to ALSA or ffplay if pw-play is absent', async () => {
    exists.mockImplementation(async command => command !== 'pw-play');
    expect(await __voiceAudioPlayerTest.resolveVoiceAudioPlayer()).toBeNull();
    expect(exists.mock.calls.map(([command]) => command)).toEqual(['pw-play']);
  });
  it('pins both file and stdin playback to the named virtual sink', async () => {
    const player = await __voiceAudioPlayerTest.resolveVoiceAudioPlayer();
    expect(player?.cmd).toBe('pw-play');
    expect(player?.fileArgs('/synthetic.wav')).toEqual(expect.arrayContaining(['--target', 'cb-voice-bench-abcd-out', '/synthetic.wav']));
    expect(player?.stdinArgs).toContain('cb-voice-bench-abcd-out');
    expect(player?.stdinArgs.at(-1)).toBe('/dev/stdin');
  });
  it('refuses a protected sink or a mismatched observation source without probing a player', async () => {
    vi.stubEnv('PULSE_SINK', 'Code Buddy AEC playback');
    expect(await __voiceAudioPlayerTest.resolveVoiceAudioPlayer()).toBeNull();
    vi.stubEnv('PULSE_SINK', 'cb-voice-bench-abcd-out');
    vi.stubEnv('CODEBUDDY_VOICE_MONITOR_SOURCE', 'default');
    expect(await __voiceAudioPlayerTest.resolveVoiceAudioPlayer()).toBeNull();
    expect(exists).not.toHaveBeenCalled();
  });
  it('preserves the historical first player when the new flags are absent', async () => {
    vi.stubEnv('CODEBUDDY_VOICE_HOST_BENCH', undefined);
    expect((await __voiceAudioPlayerTest.resolveVoiceAudioPlayer())?.cmd).toBe('aplay');
  });
});
