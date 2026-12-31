import { vi, describe, it, expect } from 'vitest';

// A missing contract fails every scenario individually on the base, not collection.
const modulePath = '../../src/voice/' + 'speech-service.js';
const { SpeechService } = await import(modulePath).catch(() => ({
  SpeechService: class {
    async transcribe() { throw new Error('common speech contract absent'); }
    async synthesize() { throw new Error('common speech contract absent'); }
  },
}));

function fixture() {
  const whisper = vi.fn().mockResolvedValue({ text: 'bonjour', segments: [] });
  const parakeet = vi.fn().mockResolvedValue({ text: 'secours', segments: [] });
  const voicebox = vi.fn().mockResolvedValue(Buffer.from('wav'));
  const pocket = vi.fn().mockResolvedValue(Buffer.from('wav'));
  const piper = vi.fn().mockResolvedValue(Buffer.from('wav'));
  const adapters = { stt: { 'faster-whisper': whisper, parakeet }, tts: { voicebox, pocket, piper } };
  return { service: new SpeechService(adapters, () => {}), whisper, parakeet, voicebox, pocket, piper };
}

describe('common speech contract: injected failures before any playback', () => {
  it('reports the actual STT fallback and the failed principal', async () => {
    const f = fixture(); f.parakeet.mockRejectedValue(new Error('principal broken'));
    const r = await f.service.transcribe('in.wav', { engine: 'parakeet' });
    expect(r.engine).toBe('faster-whisper');
    expect(r.attempts.map((a: { engine: string; status: string }) => [a.engine, a.status])).toEqual([['parakeet', 'failed'], ['faster-whisper', 'ok']]);
  });
  it('falls back from Whisper to Parakeet as well', async () => {
    const f = fixture(); f.whisper.mockRejectedValue(new Error('whisper broken'));
    expect((await f.service.transcribe('in.wav')).engine).toBe('parakeet');
  });
  it('makes total STT failure visible with both causes', async () => {
    const f = fixture(); f.whisper.mockRejectedValue(new Error('first')); f.parakeet.mockRejectedValue(new Error('second'));
    await expect(f.service.transcribe('in.wav')).rejects.toMatchObject({ code: 'ALL_ENGINES_FAILED', operation: 'stt', attempts: [{ engine: 'faster-whisper', cause: 'first' }, { engine: 'parakeet', cause: 'second' }] });
  });
  it('uses the same Voicebox -> Pocket -> Piper chain', async () => {
    const f = fixture(); f.voicebox.mockRejectedValue(new Error('voicebox')); f.pocket.mockRejectedValue(new Error('pocket'));
    const r = await f.service.synthesize('bonjour', { engine: 'voicebox' });
    expect(r.engine).toBe('piper'); expect(r.attempts).toHaveLength(3); expect(f.piper).toHaveBeenCalledTimes(1);
  });
  it('makes total TTS failure visible', async () => {
    const f = fixture(); for (const fn of [f.voicebox, f.pocket, f.piper]) fn.mockRejectedValue(new Error('unavailable'));
    await expect(f.service.synthesize('bonjour', { engine: 'voicebox' })).rejects.toMatchObject({ code: 'ALL_ENGINES_FAILED', operation: 'tts', attempts: [{ engine: 'voicebox' }, { engine: 'pocket' }, { engine: 'piper' }] });
  });
  for (const operation of ['stt', 'tts']) {
    it(`${operation}: deadline includes the fallback, without resetting the budget`, async () => {
      const f = fixture();
      const first = operation === 'stt' ? f.whisper : f.pocket;
      const last = operation === 'stt' ? f.parakeet : f.piper;
      first.mockImplementation(async () => { await new Promise(r => setTimeout(r, 20)); throw new Error('principal'); });
      let cancelled = false;
      last.mockImplementation((_input: unknown, ctx: { signal: AbortSignal }) => new Promise((_resolve, reject) => ctx.signal.addEventListener('abort', () => { cancelled = true; reject(new Error('stopped')); }, { once: true })));
      const start = Date.now();
      const promise = operation === 'stt' ? f.service.transcribe('in.wav', { timeoutMs: 60 }) : f.service.synthesize('bonjour', { timeoutMs: 60 });
      await expect(promise).rejects.toMatchObject({ code: 'DEADLINE_EXCEEDED', operation });
      expect(cancelled).toBe(true); expect(Date.now() - start).toBeLessThan(500); expect(last).toHaveBeenCalledTimes(1);
    });
    it(`${operation}: cancellation never starts a fallback`, async () => {
      const f = fixture(); const abort = new AbortController();
      (operation === 'stt' ? f.whisper : f.pocket).mockImplementation(() => new Promise(() => {}));
      const promise = operation === 'stt' ? f.service.transcribe('in.wav', { signal: abort.signal }) : f.service.synthesize('bonjour', { signal: abort.signal });
      setTimeout(() => abort.abort(), 10);
      await expect(promise).rejects.toMatchObject({ code: 'CANCELLED', operation });
      expect(operation === 'stt' ? f.parakeet : f.piper).not.toHaveBeenCalled();
    });
  }
  it('never restarts a completed phrase when the consumer fails to play it', async () => {
    const f = fixture(); const play = vi.fn().mockRejectedValue(new Error('played partially'));
    const result = await f.service.synthesize('une seule fois', { engine: 'piper' });
    await expect(play(result.audio)).rejects.toThrow('played partially');
    expect(f.piper).toHaveBeenCalledTimes(1); expect(f.pocket).not.toHaveBeenCalled();
  });
  it('rejects an unsupported engine explicitly, without a hidden provider', async () => {
    const f = fixture();
    await expect(f.service.synthesize('bonjour', { engine: 'elevenlabs' })).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(f.piper).not.toHaveBeenCalled(); expect(f.pocket).not.toHaveBeenCalled();
  });
});
