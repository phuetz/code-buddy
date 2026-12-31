import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ render: vi.fn(), run: vi.fn(), spawn: vi.fn() }));
vi.mock('../../src/voice/speech-service.js', async importOriginal => ({
  ...await importOriginal<typeof import('../../src/voice/speech-service.js')>(),
  speechContractEnabled: () => process.env.CODEBUDDY_VOICE_CONTRACT === 'true',
  renderSpeechFile: m.render,
}));
vi.mock('../../src/voice/speech-adapters.js', async importOriginal => ({ ...await importOriginal(), runSpeechCommand: m.run }));
vi.mock('node:child_process', async importOriginal => ({ ...await importOriginal(), spawn: m.spawn }));
vi.mock('../../src/utils/command-exists.js', () => ({ commandExists: async () => true }));
import { localTtsAvailable } from '../../src/voice/local-tts.js';
import { localWhisperAvailable } from '../../src/voice/local-whisper.js';
import { TextToSpeechManager } from '../../src/input/text-to-speech.js';
import { VoiceInputManager } from '../../src/input/voice-input-enhanced.js';
import { registerSpeakCommand } from '../../src/commands/cli/speak-command.js';

// The real adapter, not the mocked runner: its spawn arguments are what the CLI receives.
const { createSpeechAdapters } = await vi.importActual<typeof import('../../src/voice/speech-adapters.js')>('../../src/voice/speech-adapters.js');

let dir: string;
const executable = (name: string) => { const file = join(dir, name); writeFileSync(file, ''); chmodSync(file, 0o755); return file; };
const voice = () => { const file = join(dir, 'fr_FR-test.onnx'); writeFileSync(file, ''); return file; };
const missing = (name: string) => join(dir, 'missing', name);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'speech-availability-'));
  vi.stubEnv('CODEBUDDY_VOICE_CONTRACT', 'true');
  // Nothing installed unless a test creates it: no PATH lookup can find a host engine.
  vi.stubEnv('PATH', '');
  for (const name of ['CODEBUDDY_TTS_ENGINE', 'CODEBUDDY_SPEECH_ENGINE', 'CODEBUDDY_VOICEBOX_PROFILE', 'CODEBUDDY_POCKET_LANG',
    'CODEBUDDY_TTS_PIPER_MODEL', 'CODEBUDDY_TTS_VOICE', 'COWORK_PIPER_VOICE', 'CODEBUDDY_PIPER_VOICE', 'COWORK_PIPER_BIN']) vi.stubEnv(name, undefined);
  vi.stubEnv('CODEBUDDY_PIPER_BIN', missing('piper'));
  vi.stubEnv('CODEBUDDY_POCKET_BIN', missing('pocket-tts'));
  vi.stubEnv('CODEBUDDY_SPEECH_PYTHON', missing('python'));
  vi.stubEnv('CODEBUDDY_PARAKEET_MODEL_DIR', missing('parakeet'));
  m.render.mockResolvedValue({ outputPath: missing('reply.wav') });
  m.run.mockResolvedValue(undefined);
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.clearAllMocks(); rmSync(dir, { recursive: true, force: true }); });

describe('voice contract availability means an engine is really installed', () => {
  it('reports every surface unavailable when no engine is installed', async () => {
    vi.stubEnv('CODEBUDDY_TTS_ENGINE', 'voicebox'); // widest plan: voicebox → pocket → piper
    expect(localTtsAvailable()).toBe(false);
    expect(localWhisperAvailable()).toBe(false);
    const tts = new TextToSpeechManager({ enabled: true, provider: 'piper' });
    const stt = new VoiceInputManager();
    try {
      expect((await tts.isAvailable()).available).toBe(false);
      expect((await stt.isAvailable()).available).toBe(false);
    } finally { tts.dispose(); }
  });
  it('accepts a fallback of the plan, but a Piper binary without its .onnx voice is not an engine', async () => {
    vi.stubEnv('CODEBUDDY_PIPER_BIN', executable('piper'));
    const tts = new TextToSpeechManager({ enabled: true, provider: 'piper' });
    try {
      expect(localTtsAvailable()).toBe(false);
      expect((await tts.isAvailable()).available).toBe(false);
      vi.stubEnv('CODEBUDDY_TTS_VOICE', voice());
      expect(localTtsAvailable()).toBe(true); // pocket requested, absent; piper follows in the plan
      expect((await tts.isAvailable()).available).toBe(true);
    } finally { tts.dispose(); }
  });
  it('finds a bare engine name on PATH only, never in the working directory', () => {
    vi.stubEnv('CODEBUDDY_POCKET_BIN', undefined);
    executable('pocket-tts');
    expect(localTtsAvailable()).toBe(false);
    vi.stubEnv('PATH', dir);
    expect(localTtsAvailable()).toBe(true);
  });
  it('STT needs the configured interpreter; Parakeet also needs its model directory', () => {
    vi.stubEnv('CODEBUDDY_SPEECH_ENGINE', 'parakeet');
    mkdirSync(missing('parakeet'), { recursive: true });
    expect(localWhisperAvailable()).toBe(false);
    vi.stubEnv('CODEBUDDY_SPEECH_PYTHON', executable('python'));
    expect(localWhisperAvailable()).toBe(true);
  });
});

describe('TextToSpeechManager.speak forwards its settings to the contract', () => {
  it('forwards engine, .onnx voice and language for the Piper provider', async () => {
    vi.stubEnv('CODEBUDDY_PIPER_BIN', executable('piper'));
    const model = voice(); vi.stubEnv('CODEBUDDY_TTS_VOICE', model);
    const tts = new TextToSpeechManager({ enabled: true, provider: 'piper' });
    try {
      await tts.speak('bonjour', 'fr');
      expect(m.render).toHaveBeenCalledTimes(1);
      expect(m.render.mock.lastCall?.[1]).toMatchObject({ engine: 'piper', voice: model, language: 'fr' });
      expect(m.run).toHaveBeenCalledTimes(1);
    } finally { tts.dispose(); }
  });
  it('keeps the contract default engine and never forwards a non-Piper voice name', async () => {
    vi.stubEnv('CODEBUDDY_POCKET_BIN', executable('pocket-tts'));
    const tts = new TextToSpeechManager({ enabled: true, provider: 'edge-tts', voice: 'fr-FR-DeniseNeural' });
    try {
      await tts.speak('bonjour', 'fr');
      const options = m.render.mock.lastCall?.[1];
      expect(options).toMatchObject({ language: 'fr' });
      expect(options?.engine).toBeUndefined();
      expect(options?.voice).toBeUndefined();
    } finally { tts.dispose(); }
  });
});

describe('Pocket receives a language token its CLI accepts', () => {
  const pocketLanguage = async (language?: string) => {
    m.spawn.mockImplementation(() => {
      const child = Object.assign(new EventEmitter(), { stderr: new EventEmitter(), kill: () => {} }) as EventEmitter & Record<string, unknown>;
      child.stdin = { on: () => {}, end: () => setImmediate(() => child.emit('close', 1)) };
      return child;
    });
    await expect(createSpeechAdapters().tts.pocket('bonjour', { signal: new AbortController().signal, remainingMs: () => 1000, language }))
      .rejects.toThrow('exited 1');
    const args = m.spawn.mock.lastCall?.[1] as string[];
    return args[args.indexOf('--language') + 1];
  };
  it.each([[undefined, 'french_24l'], ['fr', 'french_24l'], ['fr-FR', 'french_24l'], ['french', 'french_24l'], ['en', 'english']])(
    'language %s → %s', async (language, token) => { expect(await pocketLanguage(language)).toBe(token); });
  it('maps CODEBUDDY_POCKET_LANG the same way', async () => {
    vi.stubEnv('CODEBUDDY_POCKET_LANG', 'fr');
    expect(await pocketLanguage()).toBe('french_24l');
  });
});

describe('buddy speak under the contract', () => {
  it('lists installed engines apart from absent ones', async () => {
    vi.stubEnv('CODEBUDDY_PIPER_BIN', executable('piper'));
    vi.stubEnv('CODEBUDDY_TTS_VOICE', voice());
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const program = new Command().exitOverride();
    registerSpeakCommand(program);
    await program.parseAsync(['node', 'buddy', 'speak', '--list-voices']);
    const output = log.mock.calls.map(call => call.join(' ')).join('\n');
    expect(output).toMatch(/\binstalled: piper(;|$)/m);
    expect(output).toMatch(/not installed: pocket, voicebox$/m);
  });

  it.each([
    ['linux', 'wav', ['aplay', 'paplay']],
    ['win32', 'mp3', ['mpv', 'ffplay']],
    ['darwin', 'ogg', ['afplay', 'mpv']],
  ] as const)('tries another player on %s and stops after success', async (platform, format, players) => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue(platform);
    const previous = process.exitCode;
    process.exitCode = undefined;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const outputPath = join(dir, 'reply.' + format);
    writeFileSync(outputPath, 'fixture');
    m.render.mockResolvedValueOnce({ outputPath });
    m.run.mockRejectedValueOnce(new Error('unavailable'));
    try {
      const program = new Command().exitOverride();
      registerSpeakCommand(program);
      await program.parseAsync(['node', 'buddy', 'speak', '--format', format, 'bonjour']);
      expect(m.render).toHaveBeenCalledTimes(1);
      expect(m.run.mock.calls.map(([command]) => command)).toEqual(players);
      expect(m.run.mock.calls[0]?.[2].signal).toBe(m.run.mock.calls[1]?.[2].signal);
      expect(process.exitCode).toBeUndefined();
      expect(existsSync(outputPath)).toBe(false);
    } finally {
      process.exitCode = previous;
    }
  });

  it('reports failure and cleans up when all players fail', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const previous = process.exitCode;
    process.exitCode = undefined;
    const outputPath = join(dir, 'reply.ogg');
    writeFileSync(outputPath, 'fixture');
    m.render.mockResolvedValueOnce({ outputPath });
    m.run.mockRejectedValue(new Error('unavailable'));
    try {
      const program = new Command().exitOverride();
      registerSpeakCommand(program);
      await program.parseAsync(['node', 'buddy', 'speak', '--format', 'ogg', 'bonjour']);
      expect(m.run.mock.calls.map(([command]) => command)).toEqual(['play', 'mpv', 'ffplay']);
      expect(process.exitCode).toBe(1);
      expect(existsSync(outputPath)).toBe(false);
    } finally {
      process.exitCode = previous;
    }
  });

  it('uses the Windows audio player for synthesized WAV files', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const program = new Command().exitOverride();
    registerSpeakCommand(program);

    await program.parseAsync(['node', 'buddy', 'speak', 'bonjour']);

    expect(m.run).toHaveBeenCalledWith(
      'powershell.exe',
      expect.arrayContaining(['-NoProfile', '-NonInteractive']),
      expect.any(Object),
    );
  });
});
