/**
 * makeDefaultStreamSpeak × ElevenLabs — the native audio stream that replaces
 * the per-sentence blocking synth+play couple (the "haché" defect), with its
 * two economic guarantees:
 *   - a phrase already paid for (permanent library, TTS cache) NEVER reopens
 *     the billed network stream;
 *   - a freshly streamed phrase is written back to the TTS cache so repeating
 *     it costs zero.
 */
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { readFileSync, writeFileSync, mkdtempSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const playerHarness = vi.hoisted(() => ({
  spawn: vi.fn(),
  commands: [] as string[],
  args: [] as string[][],
  written: [] as Buffer[],
  clips: [] as Buffer[][],
}));
const commandExists = vi.hoisted(() => vi.fn(async (command: string) => command === 'aplay'));
const cacheHarness = vi.hoisted(() => ({
  lookup: vi.fn((): string | null => null),
  store: vi.fn(),
  storedWavs: [] as Buffer[],
}));
const libraryCopy = vi.hoisted(() => vi.fn((): string | null => null));
const openElevenLabsAudioStream = vi.hoisted(() => vi.fn());
const CACHE_VOICE = vi.hoisted(() => 'elevenlabs:test-voice:model=test:format=pcm_24000');

vi.mock('child_process', () => ({ spawn: playerHarness.spawn }));
vi.mock('../../src/utils/command-exists.js', () => ({ commandExists }));
vi.mock('../../src/sensory/tts-cache.js', () => ({
  getTtsCache: () => ({
    lookup: cacheHarness.lookup,
    store: cacheHarness.store,
  }),
}));
vi.mock('../../src/sensory/elevenlabs-library.js', () => ({
  getVoiceLibrary: () => ({ copyForPlayback: libraryCopy }),
}));
vi.mock('../../src/voice/local-tts.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/voice/local-tts.js')>();
  return {
    ...actual,
    resolveTtsEngine: () => 'elevenlabs' as const,
    resolveElevenLabsCacheVoice: () => CACHE_VOICE,
    openElevenLabsAudioStream,
  };
});

import { __voiceAudioPlayerTest, DEFAULT_VOICE_STREAM_IDLE_TIMEOUT_MS } from '../../src/sensory/voice-loop.js';
import { pcm16Mono24kStreamWavHeader } from '../../src/voice/local-tts.js';
import { SpokenReplyBuffer, streamToSpeech } from '../../src/sensory/voice-stream.js';
import { RelationshipSafetyStreamGuard } from '../../src/conversation/relationship-safety.js';

function pcmBody(): Buffer {
  const pcm = Buffer.alloc(4_800);
  for (let offset = 0; offset < pcm.length; offset += 2) {
    pcm.writeInt16LE(offset % 6 === 0 ? 3_000 : -2_000, offset);
  }
  return pcm;
}

function wavStreamOf(...parts: Buffer[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of parts) controller.enqueue(new Uint8Array(part));
      controller.close();
    },
  });
}

describe('makeDefaultStreamSpeak — ElevenLabs engine', () => {
  beforeEach(() => {
    playerHarness.commands.length = 0;
    playerHarness.args.length = 0;
    playerHarness.written.length = 0;
    playerHarness.clips.length = 0;
    playerHarness.spawn.mockImplementation((command: string, args: string[], options: {
      stdio: unknown;
    }) => {
      playerHarness.commands.push(command);
      playerHarness.args.push(args);
      const child = new EventEmitter() as EventEmitter & {
        stdin: PassThrough | null;
        kill: () => boolean;
      };
      child.stdin = Array.isArray(options.stdio) ? new PassThrough() : null;
      child.kill = () => {
        queueMicrotask(() => child.emit('close', null));
        return true;
      };
      if (child.stdin) {
        const clip: Buffer[] = [];
        playerHarness.clips.push(clip);
        child.stdin.on('data', (chunk: Buffer) => {
          playerHarness.written.push(chunk);
          clip.push(Buffer.from(chunk));
        });
        child.stdin.once('finish', () => queueMicrotask(() => child.emit('close', 0)));
      } else {
        queueMicrotask(() => child.emit('close', 0));
      }
      return child;
    });
    commandExists.mockClear();
    cacheHarness.lookup.mockReset();
    cacheHarness.lookup.mockReturnValue(null);
    cacheHarness.store.mockReset();
    cacheHarness.storedWavs.length = 0;
    cacheHarness.store.mockImplementation((_text: string, _voice: string, wavPath: string) => {
      cacheHarness.storedWavs.push(readFileSync(wavPath));
    });
    libraryCopy.mockReset();
    libraryCopy.mockReturnValue(null);
    openElevenLabsAudioStream.mockReset();
    openElevenLabsAudioStream.mockImplementation(async () =>
      wavStreamOf(pcm16Mono24kStreamWavHeader(), pcmBody())
    );
    delete process.env.CODEBUDDY_ELEVENLABS_AUDIO_STREAM;
  });

  afterEach(() => {
    vi.clearAllMocks();
    delete process.env.CODEBUDDY_ELEVENLABS_AUDIO_STREAM;
  });

  it('is DEFINED for the elevenlabs engine and pipes the stream into the stdin player', async () => {
    const playerPromise = __voiceAudioPlayerTest.resolveVoiceAudioPlayer();
    const streamSpeak = __voiceAudioPlayerTest.makeDefaultStreamSpeak(playerPromise, 'elevenlabs');

    expect(streamSpeak).toBeDefined();
    expect(await streamSpeak!('Voici une phrase toute neuve.')).toBe(true);

    expect(openElevenLabsAudioStream).toHaveBeenCalledTimes(1);
    expect(playerHarness.commands).toEqual(['aplay']);
    expect(playerHarness.args[0]).toContain('-');
    const streamed = Buffer.concat(playerHarness.written);
    expect(streamed.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(streamed.length).toBeGreaterThan(44);
  });

  it.each([
    { mode: 'enregistreur stdin', real: false },
    ...(process.env.CODEBUDDY_TEST_APLAY_NULL === 'true' ? [{ mode: 'aplay fichier vers null ALSA', real: true }] : []),
  ])('livre la queue douce sans amorce tronquée ni pause forcée — $mode', async ({ real }) => {
    const captureRoot = real ? mkdtempSync(join(tmpdir(), 'cb-aplay-null-')) : '';
    const captureFiles: string[] = [];
    if (real) {
      const { spawn } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
      playerHarness.spawn.mockImplementation((cmd, args, opts) => {
        const file = join(captureRoot, `clip-${captureFiles.length}.wav`);
        const config = join(captureRoot, `alsa-${captureFiles.length}.conf`);
        captureFiles.push(file);
        // No default device exists in this config. The only slave is ALSA null.
        writeFileSync(config, `pcm.capture { type file slave.pcm { type null } file "${file}" format "wav" }\n`);
        playerHarness.commands.push(cmd);
        return spawn(cmd, ['-D', 'capture', ...args], {
          ...opts, env: { ...process.env, ALSA_CONFIG_PATH: config },
        });
      });
    }
    try {
      // Entrée ElevenLabs simulée, traitement WAV/gain/bords et stdin du lecteur réels.
      // 400 ms de parole, 150 ms à -55 dBFS, 100 ms de silence ; blocs réseau impairs.
      const pcm = Buffer.alloc(24_000 * 2 * 0.65);
      for (let i = 0; i < 24_000 * 0.55; i++) {
        const amplitude = 32767 * 10 ** ((i < 24_000 * 0.4 ? -14 : -55) / 20);
        pcm.writeInt16LE(Math.round(amplitude * Math.sin(i * 0.3)), i * 2);
      }
      const input = Buffer.concat([pcm16Mono24kStreamWavHeader(), pcm]);
      openElevenLabsAudioStream.mockImplementation(async () => {
        const chunks: Buffer[] = [];
        for (let i = 0; i < input.length; i += 1001) chunks.push(input.subarray(i, i + 1001));
        return wavStreamOf(...chunks);
      });
      const complete = `Bonjour. ${'une longue suite sans ponctuation '.repeat(7)}fin.`;
      const source = `${complete} Il a vu un`;
      async function* stream() {
        const buffer = new SpokenReplyBuffer();
        const safety = new RelationshipSafetyStreamGuard();
        for (let i = 0; i < source.length; i += 7) yield* safety.push(buffer.push(source.slice(i, i + 7)));
        yield* safety.push(buffer.finish(true));
        yield* safety.finish();
      }
      const native = __voiceAudioPlayerTest.makeDefaultStreamSpeak(
        __voiceAudioPlayerTest.resolveVoiceAudioPlayer(), 'elevenlabs',
      )!;
      const texts: string[] = [];
      const result = await streamToSpeech({
        stream: stream(), cap: 96, sanitize: (s) => s,
        streamSpeak: async (text, opts) => {
          texts.push(text);
          return native(text, { ...opts, ttsNormalizationFactor: 1 });
        },
        synth: async () => { throw new Error('Repli inattendu'); },
        play: async () => {}, guard: async (fn) => fn(),
      });
      expect(result.spoken).toBe(complete);
      expect(playerHarness.commands.every((s) => s === 'aplay')).toBe(true);
      const clips = real ? captureFiles.map((file) => [readFileSync(file)]) : playerHarness.clips;
      expect(clips).toHaveLength(texts.length);
      const threshold = 32767 * 10 ** (-65 / 20);
      const metrics: Array<{ text: string; usefulMs: number; leadingMs: number; deliveredMs: number }> = [];
      for (const [index, chunks] of clips.entries()) {
        const body = Buffer.concat(chunks).subarray(44);
        let first = -1;
        let last = -1;
        for (let i = 0; i < body.length / 2; i++) {
          if (Math.abs(body.readInt16LE(i * 2)) >= threshold) {
            if (first < 0) first = i;
            last = i;
          }
        }
        const usefulMs = (last - first) / 24;
        const leadingMs = first / 24;
        metrics.push({ text: texts[index]!, usefulMs, leadingMs, deliveredMs: body.length / 48 });
        expect(usefulMs).toBeGreaterThan(540);
        expect(usefulMs).toBeLessThan(551);
        if (index === 1) expect(leadingMs).toBeGreaterThanOrEqual(280);
        else expect(leadingMs).toBeLessThan(6);
        const deliveredMs = body.length / 48;
        const expectedMs = 570 + (index === 1 ? 280 : 0);
        if (real) {
          // aplay pads the last ALSA period with zeros. Measure content above,
          // then bound the extra silence by its explicit 300 ms buffer.
          expect(deliveredMs).toBeGreaterThanOrEqual(expectedMs - 0.5);
          expect(deliveredMs).toBeLessThan(expectedMs + 300);
        } else expect(deliveredMs).toBeCloseTo(expectedMs, 0);
      }
      const proofDir = process.env.CODEBUDDY_TEST_VOICE_PROOF_DIR;
      if (real && proofDir) {
        mkdirSync(proofDir, { recursive: true });
        writeFileSync(join(proofDir, 'mesures-aplay.json'), JSON.stringify({ source, spoken: result.spoken, metrics }, null, 2));
        for (const [i, clip] of clips.entries()) writeFileSync(join(proofDir, `aplay-${i}.wav`), Buffer.concat(clip));
      }
    } finally {
      if (captureRoot) rmSync(captureRoot, { recursive: true, force: true });
    }
  });

  // A server that sends some audio then goes silent without closing the
  // connection used to leave speak() pending forever: the play timeout killed
  // the player but never cancelled reader.read(), so the robot stayed "speaking"
  // (deaf to the user, reminders queued behind it). Audit 2026-09-24, A5.
  it('returns false after five seconds of inter-chunk inactivity with the default play timeout', async () => {
    expect(DEFAULT_VOICE_STREAM_IDLE_TIMEOUT_MS).toBe(5_000);
    expect(DEFAULT_VOICE_STREAM_IDLE_TIMEOUT_MS).toBeLessThan(10_000);
    vi.useFakeTimers();
    delete process.env.CODEBUDDY_VOICE_PLAY_TIMEOUT_MS;
    delete process.env.CODEBUDDY_VOICE_STREAM_IDLE_TIMEOUT_MS;
    const cancel = vi.fn();
    let source: ReadableStreamDefaultController<Uint8Array>;
    openElevenLabsAudioStream.mockResolvedValue(new ReadableStream<Uint8Array>({
      start(controller) {
        source = controller;
        controller.enqueue(new Uint8Array(pcm16Mono24kStreamWavHeader()));
        controller.enqueue(new Uint8Array(pcmBody()));
      },
      cancel,
    }));
    try {
      const streamSpeak = __voiceAudioPlayerTest.makeDefaultStreamSpeak(
        __voiceAudioPlayerTest.resolveVoiceAudioPlayer(), 'elevenlabs',
      )!;
      let result: boolean | undefined;
      void streamSpeak('Un flux figé.').then((value) => { result = value; });
      await vi.advanceTimersByTimeAsync(0);
      expect(playerHarness.spawn).toHaveBeenCalled();
      const kill = vi.spyOn(playerHarness.spawn.mock.results[0]!.value, 'kill');
      await vi.advanceTimersByTimeAsync(4_000);
      source!.enqueue(new Uint8Array(pcmBody()));
      await vi.advanceTimersByTimeAsync(1_000);
      expect(result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(4_000);
      expect(result).toBe(false);
      expect(cancel).toHaveBeenCalled();
      expect(kill).toHaveBeenCalledWith('SIGKILL');
    } finally {
      vi.useRealTimers();
    }
  });

  it('returns after the play timeout when the stream stalls without closing', async () => {
    process.env.CODEBUDDY_VOICE_PLAY_TIMEOUT_MS = '300';
    openElevenLabsAudioStream.mockImplementation(async () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(pcm16Mono24kStreamWavHeader()));
          controller.enqueue(new Uint8Array(pcmBody()));
          // …and nothing more: no close, no error.
        },
      }),
    );
    try {
      const playerPromise = __voiceAudioPlayerTest.resolveVoiceAudioPlayer();
      const streamSpeak = __voiceAudioPlayerTest.makeDefaultStreamSpeak(playerPromise, 'elevenlabs');
      const outcome = await Promise.race([
        streamSpeak!('Une phrase dont le flux cale.').then(() => 'terminé'),
        new Promise<string>((resolve) => setTimeout(() => resolve('bloqué'), 3_000)),
      ]);
      expect(outcome).toBe('terminé');
    } finally {
      delete process.env.CODEBUDDY_VOICE_PLAY_TIMEOUT_MS;
    }
  });

  it('stays undefined when the operator opts out via CODEBUDDY_ELEVENLABS_AUDIO_STREAM=false', () => {
    process.env.CODEBUDDY_ELEVENLABS_AUDIO_STREAM = 'false';
    const playerPromise = __voiceAudioPlayerTest.resolveVoiceAudioPlayer();
    expect(
      __voiceAudioPlayerTest.makeDefaultStreamSpeak(playerPromise, 'elevenlabs')
    ).toBeUndefined();
  });

  it('plays a TTS-cache hit from disk and NEVER opens the billed stream', async () => {
    cacheHarness.lookup.mockReturnValue('/tmp/cb-test-cached-elevenlabs.wav');
    const playerPromise = __voiceAudioPlayerTest.resolveVoiceAudioPlayer();
    const streamSpeak = __voiceAudioPlayerTest.makeDefaultStreamSpeak(playerPromise, 'elevenlabs');

    expect(await streamSpeak!('Bonjour Auteur.')).toBe(true);

    expect(cacheHarness.lookup).toHaveBeenCalledWith('Bonjour Auteur.', CACHE_VOICE);
    expect(openElevenLabsAudioStream).not.toHaveBeenCalled();
    expect(playerHarness.args[0]).toContain('/tmp/cb-test-cached-elevenlabs.wav');
  });

  it('plays a paid-library hit and NEVER opens the billed stream', async () => {
    libraryCopy.mockReturnValue('/tmp/cb-test-library-phrase.wav');
    const playerPromise = __voiceAudioPlayerTest.resolveVoiceAudioPlayer();
    const streamSpeak = __voiceAudioPlayerTest.makeDefaultStreamSpeak(playerPromise, 'elevenlabs');

    expect(await streamSpeak!('Oui je t’entends.')).toBe(true);

    expect(libraryCopy).toHaveBeenCalled();
    expect(cacheHarness.lookup).not.toHaveBeenCalled();
    expect(openElevenLabsAudioStream).not.toHaveBeenCalled();
    expect(playerHarness.args[0]).toContain('/tmp/cb-test-library-phrase.wav');
  });

  it('writes the completed streamed clip back to the TTS cache (repetition is free)', async () => {
    let completeHook: ((pcm: Buffer) => void) | undefined;
    openElevenLabsAudioStream.mockImplementation(
      async (_text: string, _env: NodeJS.ProcessEnv, options: {
        onPcmComplete?: (pcm: Buffer) => void;
      }) => {
        completeHook = options.onPcmComplete;
        return wavStreamOf(pcm16Mono24kStreamWavHeader(), pcmBody());
      }
    );
    const playerPromise = __voiceAudioPlayerTest.resolveVoiceAudioPlayer();
    const streamSpeak = __voiceAudioPlayerTest.makeDefaultStreamSpeak(playerPromise, 'elevenlabs');

    expect(await streamSpeak!('Phrase fraîchement facturée.')).toBe(true);
    expect(completeHook).toBeDefined();

    completeHook!(pcmBody());
    await vi.waitFor(() => expect(cacheHarness.store).toHaveBeenCalledTimes(1));
    expect(cacheHarness.store.mock.calls[0]![0]).toBe('Phrase fraîchement facturée.');
    expect(cacheHarness.store.mock.calls[0]![1]).toBe(CACHE_VOICE);
    // The stored WAV is a complete normalized container, not raw PCM.
    const stored = cacheHarness.storedWavs[0]!;
    expect(stored.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(stored.length).toBe(44 + pcmBody().length);
  });

  it('returns false (WAV fallback contract) when the stream cannot be opened', async () => {
    openElevenLabsAudioStream.mockResolvedValue(null);
    const playerPromise = __voiceAudioPlayerTest.resolveVoiceAudioPlayer();
    const streamSpeak = __voiceAudioPlayerTest.makeDefaultStreamSpeak(playerPromise, 'elevenlabs');

    expect(await streamSpeak!('Une phrase sans réseau.')).toBe(false);
    expect(playerHarness.commands).toEqual([]);
  });

  describe('look-ahead (prefetch) — inherits the engine harness above', () => {
  it('prefetch(text) opens the billed stream ONCE and the later streamSpeak(text) reuses it', async () => {
    const playerPromise = __voiceAudioPlayerTest.resolveVoiceAudioPlayer();
    const streamSpeak = __voiceAudioPlayerTest.makeDefaultStreamSpeak(playerPromise, 'elevenlabs')!;
    expect(typeof streamSpeak.prefetch).toBe('function');

    streamSpeak.prefetch!('Phrase préchargée pendant la précédente.');
    await new Promise((r) => setTimeout(r, 0));
    expect(openElevenLabsAudioStream).toHaveBeenCalledTimes(1);

    expect(await streamSpeak('Phrase préchargée pendant la précédente.')).toBe(true);
    expect(openElevenLabsAudioStream).toHaveBeenCalledTimes(1);
    const streamed = Buffer.concat(playerHarness.written);
    expect(streamed.subarray(0, 4).toString('ascii')).toBe('RIFF');
    expect(streamed.length).toBeGreaterThan(44);
  });

  it('a prefetched paid-library hit is played from disk and never opens the billed stream', async () => {
    libraryCopy.mockReturnValue('/tmp/cb-test-library-prefetched.wav');
    const playerPromise = __voiceAudioPlayerTest.resolveVoiceAudioPlayer();
    const streamSpeak = __voiceAudioPlayerTest.makeDefaultStreamSpeak(playerPromise, 'elevenlabs')!;

    streamSpeak.prefetch!('Oui je t’entends.');
    await new Promise((r) => setTimeout(r, 0));
    expect(await streamSpeak('Oui je t’entends.')).toBe(true);

    expect(openElevenLabsAudioStream).not.toHaveBeenCalled();
    expect(playerHarness.args[0]).toContain('/tmp/cb-test-library-prefetched.wav');
  });

  it('is not exposed for Pocket (single-request server)', () => {
    const playerPromise = __voiceAudioPlayerTest.resolveVoiceAudioPlayer();
    const streamSpeak = __voiceAudioPlayerTest.makeDefaultStreamSpeak(playerPromise, 'pocket');
    expect(streamSpeak?.prefetch).toBeUndefined();
  });

  it('an aborted prefetch is dropped: the sentence is opened fresh when finally spoken', async () => {
    const playerPromise = __voiceAudioPlayerTest.resolveVoiceAudioPlayer();
    const streamSpeak = __voiceAudioPlayerTest.makeDefaultStreamSpeak(playerPromise, 'elevenlabs')!;
    const controller = new AbortController();
    streamSpeak.prefetch!('Phrase interrompue.', { signal: controller.signal });
    await new Promise((r) => setTimeout(r, 0));
    controller.abort();

    expect(await streamSpeak('Phrase interrompue.')).toBe(true);
    // One open for the cancelled look-ahead, one honest reopen for the real turn.
    expect(openElevenLabsAudioStream).toHaveBeenCalledTimes(2);
  });
});
});
