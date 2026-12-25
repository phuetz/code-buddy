import { describe, it, expect } from 'vitest';
import { calibrateNoise, noiseThreshold, QuietDetector, TurnDetector, ConversationCaptureDetector,
  filterWhisperSegments, pcmRms, CONVERSATION_SETTINGS } from '../../src/sensory/conversation-detectors.js';

// Same 100 ms PCM16 fixtures as buddy-conversation 87b8646607; no human recording.
const block = (level: number) => { const b = Buffer.alloc(3200); for (let i = 0; i < b.length; i += 2) b.writeInt16LE(level, i); return b; };
const frames = (...sections: Array<[number, number]>) => sections.flatMap(([count, level]) => Array.from({ length: count }, () => block(level)));
const capture = (input: Buffer[]) => {
  const detector = new ConversationCaptureDetector();
  const results = input.flatMap(b => { const result = detector.advance(b); return result ? [result] : []; });
  return { detector, results };
};
describe('common conversation detector contract', () => {
  it('caps median noise at 600, threshold max(3 × noise, 300)', () => {
    expect(calibrateNoise(frames([5, 3000]))).toBe(600);
    expect(noiseThreshold(0)).toBe(300); expect(noiseThreshold(200)).toBe(600);
    expect(pcmRms(block(1000))).toBe(1000);
  });
  it('replays speech during calibration, with its first sample intact', () => {
    const { detector, results } = capture(frames([20, 3000], [25, 0]));
    expect(detector.noise).toBe(600); expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ start: 0, end: 19, reason: 'silence' });
    expect(results[0]!.pcm).toEqual(Buffer.concat(frames([3, 0], [20, 3000], [2, 0])));
  });
  it.each([2, 4, 10])('keeps a %i00 ms yes and pre/post-roll', count => {
    const { results } = capture(frames([5, 80], [5, 0], [count, 1000], [25, 0]));
    expect(results).toHaveLength(1); expect(results[0]!.end - results[0]!.start + 1).toBe(count);
    expect(results[0]!.pcm.length).toBe((count + 5) * 3200);
  });
  it.each([7, 10, 18])('does not split a %i00 ms pause', count => {
    const { results } = capture(frames([5, 0], [10, 3000], [count, 0], [10, 3000], [25, 0]));
    expect(results).toHaveLength(1); expect(results[0]!.end - results[0]!.start + 1).toBe(20 + count);
  });
  it('keeps low-RMS sparse tail samples at every sample alignment', () => {
    const voice = Buffer.concat(frames([4, 3000]));
    const tail = Buffer.alloc(16000); // 500 ms, RMS stays below the speech threshold
    for (let i = 3680; i < 3727; i++) tail.writeInt16LE(573, i * 2); // 230 ms after voice
    const useful = Buffer.concat([voice, tail.subarray(0, 3727 * 2)]);
    let canonical: Buffer | undefined;
    for (let offset = 0; offset < 1600; offset++) {
      const input = Buffer.concat([Buffer.alloc((8000 + offset) * 2), voice, tail, Buffer.alloc(96000)]);
      const blocks: Buffer[] = [];
      for (let i = 0; i + 3200 <= input.length; i += 3200) blocks.push(input.subarray(i, i + 3200));
      const { results } = capture(blocks);
      expect(results, `phase ${offset}`).toHaveLength(1);
      expect(results[0]!.pcm.includes(useful), `tail missing at phase ${offset}`).toBe(true);
      canonical ??= results[0]!.pcm;
      expect(results[0]!.pcm.equals(canonical), `padding changed at phase ${offset}`).toBe(true);
    }
  });
  it('keeps a one-unit tail inside the post-roll in silent rooms', () => {
    const input = frames([5, 0], [4, 3000], [25, 0]);
    input[11]!.writeInt16LE(1, 1600); // 250 ms after the loud voice, well below the threshold
    const { results } = capture(input);
    const expected = Buffer.concat([Buffer.alloc(9600), Buffer.concat(input.slice(5, 12)).subarray(0, 6 * 3200 + 1602), Buffer.alloc(6400)]);
    expect(results).toHaveLength(1);
    expect(results[0]!.pcm).toEqual(expected);
  });
  it('bounds the capture to a short post-roll after detected speech end', () => {
    const input = frames([5, 0], [4, 3000], [25, 0]);
    input[18]!.writeInt16LE(1, 1600); // 950 ms after the voice: beyond the post-roll, not speech
    const { results } = capture(input);
    expect(results).toHaveLength(1);
    expect(results[0]!.pcm).toEqual(Buffer.concat(frames([3, 0], [4, 3000], [2, 0])));
  });
  it.each([2, 4, 10])('trims steady room noise (amplitude 80) around a %i00 ms yes', count => {
    const { results } = capture(frames([10, 80], [count, 1000], [25, 80]));
    expect(results).toHaveLength(1);
    expect(results[0]!.pcm).toEqual(Buffer.concat(frames([3, 0], [count, 1000], [2, 0])));
  });
  it('trims random room noise (RMS ≈ 80, peaks above twice the noise) to at most 20 ms per edge', () => {
    let seed = 12345;
    const uniform = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return (seed + 1) / 2147483649; };
    const noisy = (count: number) => Array.from({ length: count }, () => {
      const b = Buffer.alloc(3200);
      for (let i = 0; i < b.length; i += 2) {
        const gauss = Math.sqrt(-2 * Math.log(uniform())) * Math.cos(2 * Math.PI * uniform());
        b.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(80 * gauss))), i);
      }
      return b;
    });
    const room = noisy(40);
    expect(room.some(b => { for (let i = 0; i < b.length; i += 2) if (Math.abs(b.readInt16LE(i)) > 240) return true; return false; })).toBe(true);
    const voice = Buffer.concat(frames([6, 1000]));
    const { detector, results } = capture([...room.slice(0, 10), ...frames([6, 1000]), ...room.slice(10, 35)]);
    expect(detector.noise).toBeGreaterThan(70); expect(detector.noise).toBeLessThan(90);
    expect(results).toHaveLength(1);
    const pcm = results[0]!.pcm;
    expect(pcm.includes(voice)).toBe(true);
    expect(pcm.subarray(0, 9600).equals(Buffer.alloc(9600))).toBe(true);
    expect(pcm.subarray(pcm.length - 6400).equals(Buffer.alloc(6400))).toBe(true);
    expect(pcm.length).toBeLessThanOrEqual(9600 + voice.length + 6400 + 2 * 640);
  });
  it('holds the turn for a weak 20 ms syllable before the closing deadline', () => {
    const syllable = block(0);
    block(500).copy(syllable, 0, 0, 640); // 20 ms at 500; 100 ms RMS is only 224
    const { results } = capture([...frames([5, 0], [4, 3000], [22, 0]), syllable, syllable,
      ...frames([2, 0], [4, 3000], [25, 0])]);
    expect(results).toHaveLength(1);
    expect(results[0]!.end - results[0]!.start + 1).toBe(34);
  });
  it('ignores silence, room noise and a sub-200 ms click', () => {
    expect(capture(frames([140, 0])).results).toHaveLength(0);
    expect(capture(frames([200, 80])).results).toHaveLength(0);
    expect(capture(frames([5, 0], [1, 3000], [150, 0])).results).toHaveLength(0);
  });
  it('bounds continuous speech at 90 s and clears old buffers', () => {
    const { results } = capture(frames([1100, 3000]));
    expect(results).toHaveLength(1); expect(results[0]!.reason).toBe('duration');
    expect(results[0]!.pcm.length).toBeLessThanOrEqual(901 * 3200);
  });
  it('requires 2 s of fresh calm after any new speech', () => {
    const quiet = new QuietDetector(80);
    for (const b of frames([19, 0])) expect(quiet.advance(b)).toBe(false);
    expect(quiet.advance(block(0))).toBe(true);
    expect(quiet.advance(block(3000))).toBe(false);
    for (const b of frames([19, 0])) expect(quiet.advance(b)).toBe(false);
    expect(quiet.advance(block(0))).toBe(true);
  });
  it('filters hallucinations per segment, preserving a healthy neighbour', () => {
    expect(filterWhisperSegments([' Oui.', 'Sous-titres réalisés par Amara.org', ' On continue.'])).toBe('Oui. On continue.');
    expect(filterWhisperSegments(['Merci d’avoir regardé', 'Abonnez-vous !'])).toBe('');
  });
  it('rejects invalid PCM, noise and settings', () => {
    expect(() => pcmRms(Buffer.alloc(3))).toThrow();
    expect(() => new TurnDetector(NaN)).toThrow();
    expect(() => new QuietDetector(-1)).toThrow();
    expect(() => new TurnDetector(0, { ...CONVERSATION_SETTINGS, brief: 0 })).toThrow();
    expect(() => new TurnDetector(0).advance(Buffer.alloc(0))).toThrow();
  });
});
