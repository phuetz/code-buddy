import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeVoiceReply } from '../../src/sensory/voice-loop.js';
import { runInterruptibleVoiceAgentTurn } from '../../src/sensory/agent-reply.js';
import { traceVoiceCaptureFinal, traceVoiceLatency, withVoiceLatencyScope } from '../../src/sensory/voice-latency.js';
import { shouldTriggerVoiceBargeIn, shouldTriggerVoiceBargeInOnSpeechStart } from '../../src/sensory/speech-reaction.js';

const dirs: string[] = [];
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'latency-'));
  dirs.push(dir);
  const file = join(dir, 'events.jsonl');
  return { dir, file, env: { CODEBUDDY_VOICE_LATENCY: 'true', CODEBUDDY_VOICE_LATENCY_JSONL: file } };
}
afterEach(() => { vi.unstubAllEnvs(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true }); });

describe('horloge vocale sans texte', () => {
  it('écrit une observation d’arrêt corrélée et sans texte', () => {
    const { file, env } = fixture();
    traceVoiceLatency('playback_stopped_observed', {
      turnId: 'turn-1', boundary: 'software_loopback', atMs: 123,
      ...{ transcript: 'ne pas conserver' },
    }, env);
    const raw = readFileSync(file, 'utf8');
    expect(JSON.parse(raw)).toMatchObject({ phase: 'playback_stopped_observed',
      turnId: 'turn-1', boundary: 'software_loopback', atMs: 123 });
    expect(raw).not.toContain('ne pas conserver');
  });
  it.each(['complete', 'fallback', 'throw', 'abort'] as const)('pairs progressive TTS boundaries on %s', async outcome => {
    const { file, env, dir } = fixture();
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    let voice: ReturnType<typeof makeVoiceReply>;
    voice = makeVoiceReply({ rootDir: dir, avatarEnabled: false,
      replyFn: async () => 'Une réponse artificielle.',
      synth: async () => join(dir, 'missing.wav'), play: async () => false,
      streamSpeak: async (_text, opts) => {
        if (outcome === 'throw') throw new Error('synthetic stream error');
        if (outcome === 'abort') voice.interrupt();
        if (outcome === 'complete') opts?.onFirstAudio?.();
        return outcome === 'complete';
      },
    });
    await voice('Une question artificielle.', { turnId: 'stream-1' });
    const records = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const stream = records.filter(r => r.phase === 'tts_stream_start' || r.phase === 'tts_stream_end');
    expect(stream).toHaveLength(2);
    expect(stream[0]).toMatchObject({ phase: 'tts_stream_start', turnId: 'stream-1' });
    expect(stream[1]).toMatchObject({ phase: 'tts_stream_end', turnId: 'stream-1', ok: outcome === 'complete' });
    expect(stream[1].atMs).toBeGreaterThanOrEqual(stream[0].atMs);
    if (outcome === 'complete' || outcome === 'abort') expect(records.map(r => r.phase)).not.toContain('tts_start');
  });

  it('documents the native start contract: missing duration cannot trigger an acoustic cut', () => {
    // Fields emitted by buddy-sense::live_audio::speech_start_event.
    const nativeStart = { rms: .12, rmsOn: .02, rmsOff: .01, adaptiveVad: true,
      sampleRate: 16000, aecActive: true, captureSourceClass: 'echo_cancel', noiseFloorRms: .02 };
    const trusted = { CODEBUDDY_SENSORY_AEC_TRUST: 'true', CODEBUDDY_SENSORY_BARGE_IN: 'true' };
    expect(shouldTriggerVoiceBargeInOnSpeechStart(nativeStart, trusted)).toBe(false);
    expect(shouldTriggerVoiceBargeInOnSpeechStart({ ...nativeStart, audioMs: 250 }, trusted)).toBe(true);
    expect(shouldTriggerVoiceBargeIn('je voudrais autre chose', { audioMs: 1200, aecActive: false }, trusted)).toBe(false);
    expect(shouldTriggerVoiceBargeIn('attends', { aecActive: false }, {})).toBe(true);
  });

  it('disabled capture tracing never inspects its payload; existing output stays byte-identical', () => {
    const { file } = fixture();
    writeFileSync(file, 'existing bytes\r\n');
    const payload = Object.defineProperty({}, 'decodeMs', { get: () => { throw new Error('inspected'); } });
    traceVoiceCaptureFinal('turn-1', payload, { CODEBUDDY_VOICE_LATENCY_JSONL: file });
    traceVoiceCaptureFinal('turn-1', payload, { CODEBUDDY_VOICE_LATENCY: 'false', CODEBUDDY_VOICE_LATENCY_JSONL: file });
    expect(readFileSync(file)).toEqual(Buffer.from('existing bytes\r\n'));
  });

  it('keeps capture durations separate from receipt timestamps, with no payload text', () => {
    const { file, env } = fixture();
    traceVoiceCaptureFinal('turn-1', { audioMs: 1500, decodeMs: 87, endpointMs: 420,
      turnDetectionMs: 12, text: 'private words', startedAtMs: 123456789 }, env);
    traceVoiceCaptureFinal('turn-2', { audioMs: -1, decodeMs: NaN, endpointMs: 'private' }, env);
    const raw = readFileSync(file, 'utf8');
    const [first, second] = raw.trim().split('\n').map(line => JSON.parse(line));
    expect(first).toMatchObject({ phase: 'capture_final', turnId: 'turn-1', captureMs: 1500, decodeMs: 87, endpointMs: 420, turnDetectionMs: 12 });
    expect(Date.parse(first.wallTime)).toBeGreaterThan(0);
    expect(second).not.toHaveProperty('decodeMs');
    expect(second).not.toHaveProperty('endpointMs');
    expect(second).not.toHaveProperty('captureMs');
    expect(raw).not.toMatch(/private|startedAtMs|123456789/);
  });

  it('records ordered provider and buffered synthesis boundaries on the same turn', async () => {
    const { file, env, dir } = fixture();
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const voice = makeVoiceReply({ rootDir: dir, avatarEnabled: false,
      replyFn: async (_text, opts) => {
        for (const phase of ['prompt_ready', 'provider_first_delta', 'generation_complete', 'semantic_review_complete'] as const) opts?.onReplyTimingPhase?.(phase);
        return 'Une réponse artificielle.';
      },
      synth: async () => join(dir, 'missing.wav'), play: async () => false,
    });
    await voice('Une question artificielle.', { turnId: 'ordered-1' });
    const records = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    const phases = records.map(r => r.phase);
    for (const [a, b] of [['text_ready', 'llm_first_delta'], ['llm_prompt_ready', 'llm_first_delta'],
      ['llm_first_delta', 'llm_generation_complete'], ['llm_generation_complete', 'tts_start'],
      ['tts_start', 'tts_end'], ['tts_end', 'playback_requested'], ['playback_requested', 'reply_end']]) {
      expect(phases.indexOf(a!)).toBeGreaterThanOrEqual(0);
      expect(phases.indexOf(b!)).toBeGreaterThan(phases.indexOf(a!));
    }
    expect(records.every(r => r.turnId === 'ordered-1')).toBe(true);
    expect(phases).not.toContain('playback_observed');
  });

  it('records a failed synthesis without inventing playback', async () => {
    const { file, env, dir } = fixture();
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const voice = makeVoiceReply({ rootDir: dir, avatarEnabled: false,
      replyFn: async () => 'Une réponse artificielle.',
      synth: async () => { throw new Error('private provider error'); }, play: async () => false,
    });
    await voice('Une question artificielle.');
    const raw = readFileSync(file, 'utf8');
    expect(raw).toContain('"phase":"tts_end"');
    expect(raw).toContain('"ok":false');
    expect(raw).not.toMatch(/private provider error|playback_requested|playback_observed/);
  });

  it('reste sans effet par défaut et refuse les liens symboliques', () => {
    const { file, dir, env } = fixture();
    const target = join(dir, 'target');
    writeFileSync(target, 'intact');
    symlinkSync(target, file);
    traceVoiceLatency('human_start', {}, env);
    expect(readFileSync(target, 'utf8')).toBe('intact');
    traceVoiceLatency('human_start', {}, { CODEBUDDY_VOICE_LATENCY_JSONL: target });
    expect(readFileSync(target, 'utf8')).toBe('intact');
  });

  it('corrèle les tâches asynchrones et ne sérialise aucun texte ajouté au payload', async () => {
    const { file, env } = fixture();
    await Promise.all([1, 2].map(pass => withVoiceLatencyScope({
      caseId: `tour-${pass}`, pass, variant: 'after', category: 'conversation',
    }, async () => {
      await new Promise(resolve => setTimeout(resolve, 3 - pass));
      traceVoiceLatency('stt_final', { turnId: 'dictée privée', ...{ text: 'secret' } }, env);
    })));
    const raw = readFileSync(file, 'utf8');
    const records = raw.trim().split('\n').map(line => JSON.parse(line));
    expect(records.map(r => r.caseId).sort()).toEqual(['tour-1', 'tour-2']);
    expect(records.every(r => Number.isFinite(r.atMs))).toBe(true);
    expect(raw).not.toMatch(/secret|dictée|turnId|text/);
    // Windows mode bits do not represent NTFS ACLs.
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it('records only enumerated STT dispositions, never free-form text', () => {
    const { file, env } = fixture();
    traceVoiceLatency('stt_final', { ...{ reason: 'empty' } }, env);
    traceVoiceLatency('stt_final', { ...{ reason: 'private transcript' } }, env);
    const raw = readFileSync(file, 'utf8');
    expect(raw).toContain('"reason":"empty"');
    expect(raw).not.toContain('private transcript');
  });

  it('ne confond pas demande de lecture et échantillon observé', () => {
    const { file, env } = fixture();
    traceVoiceLatency('playback_requested', {}, env);
    expect(readFileSync(file, 'utf8')).not.toContain('playback_observed');
    traceVoiceLatency('playback_observed', { boundary: 'software_loopback' }, env);
    expect(readFileSync(file, 'utf8')).toContain('software_loopback');
  });

  it('attend la notification du lecteur réel plutôt que sa promesse résolue', async () => {
    const { file, env, dir } = fixture();
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const voice = makeVoiceReply({
      rootDir: dir, avatarEnabled: false,
      replyFn: async (_text, opts) => {
        opts?.onReplyTimingPhase?.('provider_first_delta');
        return 'Voici une réponse de test.';
      },
      synth: async () => join(dir, 'inexistant.wav'),
      play: async (_wav, opts) => {
        expect(readFileSync(file, 'utf8')).not.toContain('playback_observed');
        opts?.onPlaybackObserved?.('software_loopback');
        opts?.onPlaybackObserved?.('software_loopback');
        return false;
      },
    });
    await voice('Une question pour le banc.');
    const rows = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(rows.filter(r => r.phase === 'playback_observed')).toHaveLength(1);
    expect(rows.map(r => r.phase)).toContain('llm_first_delta');
    expect(voice.lastTiming?.spoke).toBe(false);
  });

  it('ne prend pas un avis ACT pour un premier delta fournisseur', async () => {
    const timing = vi.fn();
    const agent = {
      async *processUserMessageStream() {
        yield { type: 'content', content: 'Context Warning' };
        yield { type: 'content', content: 'Réponse après le contrôle sémantique.' };
      },
      getChatHistory: () => [{ type: 'assistant', content: 'Un résultat.' }],
      abortCurrentOperation: vi.fn(),
    };
    await expect(runInterruptibleVoiceAgentTurn(agent, 'Question', { onReplyTimingPhase: timing }))
      .resolves.toBe('Un résultat.');
    expect(timing).not.toHaveBeenCalled();
  });

  it('ne déduit pas une observation sonore du succès déclaré par un lecteur', async () => {
    const { file, env, dir } = fixture();
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    const voice = makeVoiceReply({
      rootDir: dir, avatarEnabled: false,
      replyFn: async () => 'Une réponse artificielle.',
      synth: async () => join(dir, 'inexistant.wav'),
      play: async () => true,
    });
    await voice('Une autre question.');
    expect(voice.lastTiming?.spoke).toBe(true);
    const raw = readFileSync(file, 'utf8');
    expect(raw).toContain('playback_requested');
    expect(raw).not.toContain('playback_observed');
  });
});
