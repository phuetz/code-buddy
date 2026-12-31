import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const childProcess = vi.hoisted(() => ({
  execFileSync: vi.fn(),
  execSync: vi.fn(),
}));

vi.mock('child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('child_process')>(),
  ...childProcess,
}));

vi.mock('../../src/talk-mode/providers/audioreader-tts.js', () => ({
  AudioReaderTTSProvider: class {
    async initialize(): Promise<void> {}
    async isAvailable(): Promise<boolean> {
      return true;
    }
    async listVoices(): Promise<never[]> {
      return [];
    }
    async synthesize(
      _text: string,
      options?: { format?: string },
    ): Promise<{ audio: Buffer; format: string }> {
      const format = options?.format === 'mp3' || options?.format === 'ogg'
        ? options.format
        : 'wav';
      return { audio: Buffer.from(`fake-${format}-data`), format };
    }
    async shutdown(): Promise<void> {}
  },
}));

import { registerSpeakCommand } from '../../src/commands/cli/speak-command.js';
import { makeTmpDir, removeTmpDir } from '../helpers/tmp.js';

const temporaryDirectories: string[] = [];
let previousExitCode: typeof process.exitCode;

beforeEach(() => {
  previousExitCode = process.exitCode;
  childProcess.execFileSync.mockReset();
  childProcess.execSync.mockReset();
  process.exitCode = undefined;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  process.exitCode = previousExitCode;
  for (const directory of temporaryDirectories.splice(0)) {
    removeTmpDir(directory);
  }
});

function createProgram(): Command {
  const program = new Command();
  program.exitOverride();
  program.configureOutput({ writeOut: () => {}, writeErr: () => {} });
  registerSpeakCommand(program);
  return program;
}

describe('speak CLI command', () => {
  it('writes the synthesized WAV to --out without playing or deleting it', async () => {
    const directory = makeTmpDir('r13-speak-');
    temporaryDirectories.push(directory);
    const outputPath = path.join(directory, 'answer.wav');

    await createProgram().parseAsync(['node', 'test', 'speak', '--out', outputPath, 'bonjour']);

    expect(fs.existsSync(outputPath)).toBe(true);
    expect(fs.readFileSync(outputPath, 'utf8')).toBe('fake-wav-data');
  });

  it('creates the parent directory and writes --out', async () => {
    const directory = makeTmpDir('r30-speak-');
    temporaryDirectories.push(directory);
    const outputPath = path.join(directory, 'nested', 'out', 'answer.wav');

    await createProgram().parseAsync(['node', 'test', 'speak', '--out', outputPath, 'bonjour']);

    expect(fs.readFileSync(outputPath, 'utf8')).toBe('fake-wav-data');
  });

  it('honors --format ogg on --out', async () => {
    const directory = makeTmpDir('r30-speak-ogg-');
    temporaryDirectories.push(directory);
    const outputPath = path.join(directory, 'nested', 'answer.ogg');

    await createProgram().parseAsync([
      'node',
      'test',
      'speak',
      '--format',
      'ogg',
      '--out',
      outputPath,
      'bonjour',
    ]);

    expect(fs.existsSync(outputPath)).toBe(true);
    expect(fs.readFileSync(outputPath, 'utf8')).toBe('fake-ogg-data');
  });

  it('refuses an unsupported --format', async () => {
    const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit:${code ?? 0}`);
    }) as never);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await expect(
        createProgram().parseAsync(['node', 'test', 'speak', '--format', 'flac', 'bonjour']),
      ).rejects.toThrow(/exit:1/);
      expect(errorSpy.mock.calls.map((call) => call.join(' ')).join('\n')).toContain(
        "Unsupported --format 'flac'",
      );
    } finally {
      exitSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('keeps the temporary audio file and reports failure when no player is available', async () => {
    childProcess.execSync.mockImplementation(() => {
      throw new Error('player unavailable');
    });
    childProcess.execFileSync.mockImplementation(() => {
      throw new Error('player unavailable');
    });
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});

    await createProgram().parseAsync(['node', 'test', 'speak', 'bonjour']);

    const savedLine = logSpy.mock.calls
      .map((call) => call.join(' '))
      .find((line) => line.startsWith('Audio saved to: '));
    const savedPath = savedLine?.slice('Audio saved to: '.length);
    expect(process.exitCode).toBe(1);
    expect(savedPath).toBeTruthy();
    expect(fs.existsSync(savedPath!)).toBe(true);
    fs.unlinkSync(savedPath!);
  });

  it('uses the Windows audio player for WAV playback', async () => {
    const directory = makeTmpDir("speak player's path -", os.tmpdir());
    temporaryDirectories.push(directory);
    vi.stubEnv('TEMP', directory);
    vi.stubEnv('TMP', directory);
    vi.stubEnv('TMPDIR', directory);
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    childProcess.execSync.mockReturnValue(Buffer.alloc(0));
    childProcess.execFileSync.mockReturnValue(Buffer.alloc(0));

    await createProgram().parseAsync(['node', 'test', 'speak', 'bonjour']);

    const [command, args, options] = childProcess.execFileSync.mock.calls[0]!;
    expect(command).toBe('powershell.exe');
    expect(args).toEqual(expect.arrayContaining(['-NoProfile', '-NonInteractive', '-EncodedCommand']));
    expect(options).toEqual({ stdio: 'inherit' });
    const encodedCommand = args![args!.indexOf('-EncodedCommand') + 1]!;
    const script = Buffer.from(encodedCommand, 'base64').toString('utf16le');
    expect(script).toContain("$ErrorActionPreference = 'Stop'");
    expect(script).not.toContain(directory);
    const encodedPath = /FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(script)?.[1];
    expect(encodedPath).toBeTruthy();
    expect(path.dirname(Buffer.from(encodedPath!, 'base64').toString('utf8'))).toBe(directory);
  });

  it('tries another Ogg player on macOS if the system player fails', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('darwin');
    childProcess.execFileSync.mockImplementationOnce(() => { throw new Error('unsupported'); });
    await createProgram().parseAsync(['node', 'test', 'speak', '--format', 'ogg', 'bonjour']);
    expect(childProcess.execFileSync.mock.calls.map(([name]) => name)).toEqual(['afplay', 'mpv']);
    expect(process.exitCode).toBeUndefined();
  });

  it('does not send MP3 data to aplay', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    childProcess.execSync.mockReturnValue(Buffer.alloc(0));
    childProcess.execFileSync.mockReturnValue(Buffer.alloc(0));

    await createProgram().parseAsync(['node', 'test', 'speak', '--format', 'mp3', 'bonjour']);

    expect(childProcess.execFileSync).toHaveBeenCalled();
    expect(childProcess.execFileSync.mock.calls[0]?.[0]).not.toBe('aplay');
  });
});
