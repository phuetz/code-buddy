/**
 * narration — local/ElevenLabs voiceover synthesis + clip muxing.
 *
 * Pure: voice resolution and media argv builders. I/O: synthesize with injected
 * spawn/fetch, proving the fail-open contract (provider errors → local fallback
 * or null, never throws).
 */
import { copyFileSync, writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';
import { spawn } from 'child_process';

import {
  resolvePiperVoice,
  buildPiperArgs,
  buildElevenLabsWavArgs,
  buildMuxNarrationArgs,
  synthesizeNarration,
  synthesizeLocalizedNarration,
  muxNarration,
} from '../../../src/tools/video/narration.js';
import { logger } from '../../../src/utils/logger.js';
import { repoScratchRoot } from '../../helpers/tmp.js';

const temporaryDirectories: string[] = [];

async function temporaryOutput(name: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'codebuddy-narration-'));
  temporaryDirectories.push(directory);
  return join(directory, name);
}

function makeSpawn(
  opts: {
    piperCode?: number;
    piperWrites?: boolean;
    elevenLabsWrites?: boolean;
    probeDur?: string;
    seen?: string[][];
  } = {}
): typeof spawn {
  return ((cmd: string, args: string[]) => {
    opts.seen?.push([cmd, ...args]);
    const child = new EventEmitter() as unknown as ReturnType<typeof spawn> & {
      stdout: EventEmitter;
      stderr: EventEmitter;
      stdin: { write: () => void; end: () => void };
      kill: () => void;
    };
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = { write: () => undefined, end: () => undefined };
    child.kill = () => undefined;
    const isProbe = cmd.includes('ffprobe');
    const isFfmpeg = cmd.includes('ffmpeg');
    const isPiper = !isProbe && !isFfmpeg;
    if (isFfmpeg && opts.elevenLabsWrites !== false) {
      const input = args[args.indexOf('-i') + 1]!;
      copyFileSync(input, args[args.length - 1]!);
    }
    setImmediate(() => {
      if (isPiper && (opts.piperCode ?? 0) === 0 && opts.piperWrites !== false) {
        const output = args[args.indexOf('--output_file') + 1];
        if (output) writeFileSync(output, 'new wav');
      }
      if (isProbe) {
        child.stdout.emit('data', Buffer.from(`${opts.probeDur ?? '4.20'}\n`));
        child.emit('close', 0);
      } else {
        child.emit('close', opts.piperCode ?? 0);
      }
    });
    return child;
  }) as unknown as typeof spawn;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) =>
      rm(directory, { recursive: true, force: true }),
    ),
  );
});

describe('resolvePiperVoice', () => {
  it('reads CODEBUDDY_TTS_VOICE then CODEBUDDY_TTS_PIPER_MODEL, else null', () => {
    expect(resolvePiperVoice({ CODEBUDDY_TTS_VOICE: '/v.onnx' } as NodeJS.ProcessEnv)).toBe(
      '/v.onnx'
    );
    expect(resolvePiperVoice({ CODEBUDDY_TTS_PIPER_MODEL: '/m.onnx' } as NodeJS.ProcessEnv)).toBe(
      '/m.onnx'
    );
    expect(resolvePiperVoice({} as NodeJS.ProcessEnv)).toBeNull();
  });
});

describe('pure argv builders', () => {
  it('buildPiperArgs', () => {
    expect(buildPiperArgs('/voice.onnx', '/out.wav')).toEqual([
      '--model',
      '/voice.onnx',
      '--output_file',
      '/out.wav',
    ]);
  });

  it('buildElevenLabsWavArgs converts MP3 to 48 kHz stereo WAV', () => {
    expect(buildElevenLabsWavArgs('/tmp/input.mp3', '/tmp/output.wav')).toEqual([
      '-y',
      '-hide_banner',
      '-loglevel',
      'error',
      '-i',
      '/tmp/input.mp3',
      '-ar',
      '48000',
      '-ac',
      '2',
      '/tmp/output.wav',
    ]);
  });

  it('buildMuxNarrationArgs delays + trims narration and copies video', () => {
    const args = buildMuxNarrationArgs('/clip.mp4', '/nar.wav', '/out.mp4', 7.4, 0.5);
    const s = args.join(' ');
    expect(s).toContain('adelay=500:all=1');
    expect(s).toContain('atrim=0:7.4');
    expect(s).toContain('-c:v copy');
    expect(args).toEqual(expect.arrayContaining(['-map', '0:v', '-map', '[a]']));
    expect(args[args.length - 1]).toBe('/out.mp4');
  });
});

describe('synthesizeNarration (injected)', () => {
  const env = { CODEBUDDY_TTS_VOICE: '/voice.onnx' } as NodeJS.ProcessEnv;

  it('returns the path + probed duration on success', async () => {
    const seen: string[][] = [];
    const outputPath = await temporaryOutput('n.wav');
    const r = await synthesizeNarration('Bonjour le monde', outputPath, {
      spawn: makeSpawn({ probeDur: '4.20', seen }),
      env,
    });
    expect(r).toEqual({ path: outputPath, duration: 4.2 });
    // Piper was invoked with the resolved voice + output file.
    expect(seen.some((a) => a.includes('--model') && a.includes('/voice.onnx'))).toBe(true);
    expect(
      seen.some((a) => a[a.indexOf('--output_file') + 1] === outputPath),
    ).toBe(false);
  });

  it('fail-open: empty text → null (no spawn)', async () => {
    expect(await synthesizeNarration('   ', '/tmp/n.wav', { spawn: makeSpawn(), env })).toBeNull();
  });

  it('fail-open: no configured voice → null', async () => {
    expect(
      await synthesizeNarration('hello', '/tmp/n.wav', {
        spawn: makeSpawn(),
        env: {} as NodeJS.ProcessEnv,
      })
    ).toBeNull();
  });

  it('fail-open: Piper error → null', async () => {
    const outputPath = await temporaryOutput('n.wav');
    expect(
      await synthesizeNarration('hello', outputPath, { spawn: makeSpawn({ piperCode: 1 }), env })
    ).toBeNull();
  });

  it('rejects a successful Piper exit that leaves an old WAV untouched', async () => {
    const temporary = await mkdtemp(join(repoScratchRoot(process.cwd()), '.narration-stale-'));
    try {
      const outputPath = join(temporary, 'narration.wav');
      await writeFile(outputPath, 'old wav');
      const result = await synthesizeNarration('new text', outputPath, {
        spawn: makeSpawn({ piperWrites: false }),
        env,
      });
      expect(result).toBeNull();
      expect(await readFile(outputPath, 'utf8')).toBe('old wav');
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  });

  it('never selects paid ElevenLabs in auto mode', async () => {
    const fetchMock = vi.fn<typeof fetch>();
    const outputPath = await temporaryOutput('n.wav');
    const result = await synthesizeNarration('Reste en local', outputPath, {
      fetchImpl: fetchMock,
      spawn: makeSpawn(),
      env: {
        ELEVENLABS_API_KEY: 'available-but-paid',
        CODEBUDDY_TTS_VOICE: '/voice.onnx',
      } as NodeJS.ProcessEnv,
    });

    expect(result).toEqual({ path: outputPath, duration: 4.2 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('synthesizes with explicitly selected ElevenLabs and converts to WAV', async () => {
    const temporary = await mkdtemp(join(tmpdir(), 'narration-elevenlabs-'));
    try {
      const outputPath = join(temporary, 'narration.wav');
      const seen: string[][] = [];
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
        new Response(Buffer.from('fake elevenlabs mp3'), { status: 200 }),
      );

      const result = await synthesizeNarration('Bonjour depuis ElevenLabs', outputPath, {
        provider: 'elevenlabs',
        elevenLabsVoiceId: 'explicit-voice',
        fetchImpl: fetchMock,
        spawn: makeSpawn({ seen }),
        env: {
          ELEVENLABS_API_KEY: 'direct-api-key',
          CODEBUDDY_ELEVENLABS_VOICE: 'ignored-env-voice',
        } as NodeJS.ProcessEnv,
      });

      expect(result).toEqual({
        path: outputPath,
        duration: 4.2,
        provider: 'elevenlabs',
      });
      expect(await readFile(outputPath, 'utf8')).toBe('fake elevenlabs mp3');
      expect(seen.some(([command]) => command?.includes('ffmpeg'))).toBe(true);
      expect(fetchMock).toHaveBeenCalledOnce();
      const [url, init] = fetchMock.mock.calls[0]!;
      expect(url).toBe(
        'https://api.elevenlabs.io/v1/text-to-speech/explicit-voice',
      );
      expect(init?.headers).toMatchObject({
        'xi-api-key': 'direct-api-key',
        'Content-Type': 'application/json',
      });
      expect(JSON.parse(String(init?.body))).toEqual({
        text: 'Bonjour depuis ElevenLabs',
        model_id: 'eleven_multilingual_v2',
        voice_settings: {
          stability: 0.45,
          similarity_boost: 0.75,
        },
      });
    } finally {
      await rm(temporary, { recursive: true });
    }
  });

  it('rejects ElevenLabs exit 0 when a stale WAV is left untouched', async () => {
    const temporary = await mkdtemp(join(tmpdir(), 'narration-elevenlabs-stale-'));
    try {
      const outputPath = join(temporary, 'narration.wav');
      await writeFile(outputPath, 'old elevenlabs wav');
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
        new Response(Buffer.from('fake elevenlabs mp3'), { status: 200 }),
      );

      const result = await synthesizeNarration('Nouveau texte', outputPath, {
        provider: 'elevenlabs',
        fetchImpl: fetchMock,
        spawn: makeSpawn({ elevenLabsWrites: false }),
        env: { ELEVENLABS_API_KEY: 'direct-api-key' } as NodeJS.ProcessEnv,
      });

      expect(result).toBeNull();
      expect(await readFile(outputPath, 'utf8')).toBe('old elevenlabs wav');
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  });

  it('falls back without throwing when the ElevenLabs key is absent', async () => {
    const temporary = await mkdtemp(join(tmpdir(), 'narration-elevenlabs-no-key-'));
    try {
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      const fetchMock = vi.fn<typeof fetch>();
      const outputPath = join(temporary, 'n.wav');
      const result = await synthesizeNarration('Fallback local', outputPath, {
        provider: 'elevenlabs',
        fetchImpl: fetchMock,
        mediaEnvPath: join(temporary, 'missing-media.env'),
        spawn: makeSpawn(),
        env: { CODEBUDDY_TTS_VOICE: '/voice.onnx' } as NodeJS.ProcessEnv,
      });

      expect(result).toEqual({ path: outputPath, duration: 4.2 });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('ELEVENLABS_API_KEY'));
    } finally {
      await rm(temporary, { recursive: true });
    }
  });

  it('falls back to Piper and warns on an ElevenLabs HTTP 401', async () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response('unauthorized', { status: 401 }),
    );

    const outputPath = await temporaryOutput('n.wav');
    const result = await synthesizeNarration('Fallback après 401', outputPath, {
      provider: 'elevenlabs',
      fetchImpl: fetchMock,
      spawn: makeSpawn(),
      env: {
        ELEVENLABS_API_KEY: 'rejected-key',
        CODEBUDDY_TTS_VOICE: '/voice.onnx',
      } as NodeJS.ProcessEnv,
    });

    expect(result).toEqual({ path: outputPath, duration: 4.2 });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('HTTP 401'));
  });

  it('loads the exact ElevenLabs key from a BOM/space-padded media.env line', async () => {
    const temporary = await mkdtemp(join(tmpdir(), 'narration-elevenlabs-env-'));
    try {
      const mediaEnvPath = join(temporary, 'media.env');
      const outputPath = join(temporary, 'narration.mp3');
      await writeFile(
        mediaEnvPath,
        '\uFEFFELEVEN_VOICE_FR=wrong-prefix\n  ELEVENLABS_API_KEY = \uFEFFfile-api-key  \n',
      );
      const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
        new Response(Buffer.from('mp3 from env key'), { status: 200 }),
      );

      const result = await synthesizeNarration('Clé depuis le fichier', outputPath, {
        fetchImpl: fetchMock,
        mediaEnvPath,
        spawn: makeSpawn({ probeDur: '1.25' }),
        env: {
          CODEBUDDY_TTS_ENGINE: 'elevenlabs',
          CODEBUDDY_ELEVENLABS_VOICE: 'env-voice',
        } as NodeJS.ProcessEnv,
      });

      expect(result).toEqual({
        path: outputPath,
        duration: 1.25,
        provider: 'elevenlabs',
      });
      expect(await readFile(outputPath, 'utf8')).toBe('mp3 from env key');
      expect(fetchMock).toHaveBeenCalledWith(
        'https://api.elevenlabs.io/v1/text-to-speech/env-voice',
        expect.objectContaining({
          headers: expect.objectContaining({ 'xi-api-key': 'file-api-key' }),
        }),
      );
    } finally {
      await rm(temporary, { recursive: true });
    }
  });
});

describe('synthesizeLocalizedNarration', () => {
  it('uses an explicit Piper profile instead of the global environment voice', async () => {
    const seen: string[][] = [];
    const outputPath = await temporaryOutput('localized.wav');
    const result = await synthesizeLocalizedNarration(
      {
        text: 'Hello',
        outputPath,
        locale: 'en-us',
        voiceProfileId: 'lisa-en-v1',
        fallbackPolicy: 'none',
      },
      {
        spawn: makeSpawn({ seen }),
        env: { CODEBUDDY_TTS_VOICE: '/wrong-global.onnx' } as NodeJS.ProcessEnv,
        resolveVoiceProfile: async () => ({
          id: 'lisa-en-v1',
          locale: 'en-US',
          provider: 'piper',
          modelPath: '/approved/lisa-en.onnx',
          commercialUseApproved: true,
          provenanceRef: 'voice-rights/lisa-en-v1',
        }),
      },
    );
    expect(result).toMatchObject({
      locale: 'en-US',
      voiceProfileId: 'lisa-en-v1',
      provider: 'piper',
    });
    expect(seen.some((args) => args.includes('/approved/lisa-en.onnx'))).toBe(true);
    expect(seen.some((args) => args.includes('/wrong-global.onnx'))).toBe(false);
  });

  it('passes the approved voice and language to Pocket', async () => {
    const seen: unknown[] = [];
    const outputPath = await temporaryOutput('pocket-localized.wav');
    const result = await synthesizeLocalizedNarration(
      {
        text: 'Bonjour',
        outputPath,
        locale: 'fr-FR',
        voiceProfileId: 'lisa-fr-v1',
        fallbackPolicy: 'none',
      },
      {
        spawn: makeSpawn(),
        resolveVoiceProfile: async () => ({
          id: 'lisa-fr-v1',
          locale: 'fr-FR',
          provider: 'pocket',
          voice: 'estelle',
          language: 'french',
          highQuality: true,
          commercialUseApproved: true,
          provenanceRef: 'voice-rights/lisa-fr-v1',
        }),
        pocketSynthesize: async (text, options) => {
          seen.push(text, options);
          return Buffer.from('fake wav');
        },
      },
    );
    expect(seen).toEqual([
      'Bonjour',
      { voice: 'estelle', language: 'french', highQuality: true },
    ]);
    expect(result).toMatchObject({ locale: 'fr-FR', provider: 'pocket' });
  });

  it('fails closed for mismatched locale, missing rights or missing profile', async () => {
    const request = {
      text: 'Hello',
      outputPath: '/tmp/no.wav',
      locale: 'en-US',
      voiceProfileId: 'voice-v1',
      fallbackPolicy: 'none' as const,
    };
    expect(
      await synthesizeLocalizedNarration(request, {
        resolveVoiceProfile: async () => ({
          id: 'voice-v1',
          locale: 'fr-FR',
          provider: 'piper',
          modelPath: '/voice.onnx',
          commercialUseApproved: true,
          provenanceRef: 'rights/voice-v1',
        }),
      }),
    ).toBeNull();
    expect(
      await synthesizeLocalizedNarration(request, {
        resolveVoiceProfile: async () => ({
          id: 'voice-v1',
          locale: 'en-US',
          provider: 'piper',
          modelPath: '/voice.onnx',
          commercialUseApproved: false,
          provenanceRef: '',
        }),
      }),
    ).toBeNull();
    expect(await synthesizeLocalizedNarration(request)).toBeNull();
  });

  it('rejects a localized Piper exit that leaves an old WAV untouched', async () => {
    const temporary = await mkdtemp(join(repoScratchRoot(process.cwd()), '.narration-localized-stale-'));
    try {
      const outputPath = join(temporary, 'localized.wav');
      await writeFile(outputPath, 'old localized wav');
      const result = await synthesizeLocalizedNarration(
        {
          text: 'New localized text',
          outputPath,
          locale: 'en-US',
          voiceProfileId: 'voice-v1',
          fallbackPolicy: 'none',
        },
        {
          spawn: makeSpawn({ piperWrites: false }),
          resolveVoiceProfile: async () => ({
            id: 'voice-v1',
            locale: 'en-US',
            provider: 'piper',
            modelPath: '/voice.onnx',
            commercialUseApproved: true,
            provenanceRef: 'rights/voice-v1',
          }),
        },
      );
      expect(result).toBeNull();
      expect(await readFile(outputPath, 'utf8')).toBe('old localized wav');
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  });
});

describe('muxNarration', () => {
  it('rejects a successful ffmpeg exit when no muxed file exists', async () => {
    const temporary = await mkdtemp(join(repoScratchRoot(process.cwd()), '.narration-mux-'));
    try {
      const outPath = join(temporary, 'muxed.mp4');
      const fakeSpawn = ((cmd: string) => {
        const child = new EventEmitter() as unknown as {
          stdout: EventEmitter;
          stderr: EventEmitter;
          kill: () => void;
          on: EventEmitter['on'];
        };
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = () => undefined;
        setImmediate(() => child.emit('close', cmd.includes('ffmpeg') ? 0 : 0));
        return child;
      }) as never;
      const result = await muxNarration('/clip.mp4', '/narration.wav', outPath, 4, 0.6, {
        spawn: fakeSpawn,
      });
      expect(result).toBe(false);
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  });
});

it('waits for process exit on mux timeout and preserves the timeout outcome', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const child = Object.assign(new EventEmitter(), { pid: 12345, kill: vi.fn(() => true) });
  const fake = (() => child) as unknown as typeof spawn;
  try {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    let returned = false;
    const result = muxNarration('fixture', 'fixture', 'fixture', 4, 0, { spawn: fake, timeoutMs: 5 })
      .then(value => { returned = true; return value; });
    await vi.waitFor(() => expect(child.kill).toHaveBeenCalledWith('SIGKILL'));
    expect.soft(returned).toBe(false);
    child.emit('exit', null);
    child.emit('close', 0);
    expect(await result).toBe(false);
  } finally { Object.defineProperty(process, 'platform', descriptor); }
});
