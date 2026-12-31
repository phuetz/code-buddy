/**
 * RTK Command Proxy Tests
 */

import fs from 'node:fs';
import path from 'node:path';
import { vi } from 'vitest';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';
import * as commands from '../../src/utils/command-exists.js';
import {
  isRTKAvailable,
  resetRTKCache,
  wrapWithRTK,
  isRTKCompatible,
  getCompressionStats,
} from '../../src/utils/rtk-compressor.js';

let bin: string;
const lookup = vi.spyOn(commands, 'executableCandidates');

beforeEach(() => {
  resetRTKCache();
  lookup.mockClear();
  bin = makeTmpDir('rtk-proxy-');
  vi.stubEnv('PATH', bin);
});

afterEach(() => {
  vi.unstubAllEnvs();
  removeTestDir(bin);
});

function installRtk() {
  fs.writeFileSync(path.join(bin, process.platform === 'win32' ? 'rtk.exe' : 'rtk'), '', { mode: 0o755 });
}

describe('isRTKAvailable', () => {
  it('should return true when rtk binary is found', () => {
    installRtk();

    expect(isRTKAvailable()).toBe(true);
    if (process.platform === 'win32') {
      expect(lookup).toHaveBeenCalledWith('rtk', process.cwd(), expect.objectContaining({
        PATH: [process.cwd(), bin].join(';'), PATHEXT: expect.stringMatching(/^\.PS1;/),
      }), 'win32');
    } else {
      expect(lookup).toHaveBeenCalledWith('rtk', process.cwd(), expect.objectContaining({ PATH: bin }), process.platform);
    }
  });

  it('does not probe or use a cached RTK while imports are present', () => {
    const root = makeTmpDir('rtk-import-');
    try {
      installRtk();
      vi.stubEnv('CODEBUDDY_IMPORTED_SKILL_ROOTS', root);
      fs.mkdirSync(path.join(root, 'imported-document'));
      expect(isRTKAvailable()).toBe(false);
      expect(lookup).not.toHaveBeenCalled();
      vi.stubEnv('CODEBUDDY_IMPORTED_SKILL_ROOTS', '');
      expect(isRTKAvailable()).toBe(true);
      vi.stubEnv('CODEBUDDY_IMPORTED_SKILL_ROOTS', root);
      expect(wrapWithRTK('git status')).toBe('git status');
    } finally {
      vi.unstubAllEnvs();
      removeTestDir(root);
    }
  });

  it('should return false when rtk binary is not found', () => {
    expect(isRTKAvailable()).toBe(false);
  });

  it('should cache the PATH expansion', () => {
    installRtk();

    isRTKAvailable();
    isRTKAvailable();
    isRTKAvailable();

    expect(lookup).toHaveBeenCalledTimes(1);
  });

  it('should reset cache with resetRTKCache', () => {
    installRtk();

    isRTKAvailable();
    expect(lookup).toHaveBeenCalledTimes(1);

    resetRTKCache();
    isRTKAvailable();
    expect(lookup).toHaveBeenCalledTimes(2);
  });
});

describe('wrapWithRTK', () => {
  beforeEach(() => {
    // Make RTK available for wrapping tests
    installRtk();
    isRTKAvailable(); // warm cache
  });

  it('should wrap supported commands with rtk prefix', () => {
    expect(wrapWithRTK('git status')).toBe('rtk git status');
    expect(wrapWithRTK('ls -la src/')).toBe('rtk ls -la src/');
    expect(wrapWithRTK('grep -r "pattern" .')).toBe('rtk grep -r "pattern" .');
    expect(wrapWithRTK('find . -name "*.ts"')).toBe('rtk find . -name "*.ts"');
    expect(wrapWithRTK('cargo test')).toBe('rtk cargo test');
    expect(wrapWithRTK('docker ps')).toBe('rtk docker ps');
    expect(wrapWithRTK('npx tsc --noEmit')).toBe('rtk npx tsc --noEmit');
  });

  it('should not wrap unsupported commands', () => {
    expect(wrapWithRTK('echo hello')).toBe('echo hello');
    expect(wrapWithRTK('cat file.txt')).toBe('cat file.txt');
    expect(wrapWithRTK('node script.js')).toBe('node script.js');
    expect(wrapWithRTK('python app.py')).toBe('python app.py');
  });

  it('should wrap npm run but not npm list/install', () => {
    expect(wrapWithRTK('npm run build')).toBe('rtk npm run build');
    expect(wrapWithRTK('npm run test')).toBe('rtk npm run test');
    expect(wrapWithRTK('npm list')).toBe('npm list');
    expect(wrapWithRTK('npm install express')).toBe('npm install express');
    expect(wrapWithRTK('npm outdated')).toBe('npm outdated');
  });

  it('should not wrap interactive/editor commands', () => {
    expect(wrapWithRTK('vim file.txt')).toBe('vim file.txt');
    expect(wrapWithRTK('nano file.txt')).toBe('nano file.txt');
    expect(wrapWithRTK('ssh user@host')).toBe('ssh user@host');
    expect(wrapWithRTK('sudo rm -rf /tmp/test')).toBe('sudo rm -rf /tmp/test');
  });

  it('should not double-wrap rtk commands', () => {
    expect(wrapWithRTK('rtk git status')).toBe('rtk git status');
  });

  it('should not wrap commands piped to head/tail/wc', () => {
    expect(wrapWithRTK('git log | head -5')).toBe('git log | head -5');
    expect(wrapWithRTK('npm list | tail -10')).toBe('npm list | tail -10');
    expect(wrapWithRTK('ls -la | wc -l')).toBe('ls -la | wc -l');
  });

  it('should return original when RTK is not available', () => {
    resetRTKCache();
    vi.stubEnv('PATH', path.join(bin, 'missing'));
    expect(wrapWithRTK('git status')).toBe('git status');
  });
});

describe('isRTKCompatible', () => {
  it('should return true for supported commands', () => {
    expect(isRTKCompatible('git status')).toBe(true);
    expect(isRTKCompatible('ls -la')).toBe(true);
    expect(isRTKCompatible('docker compose up')).toBe(true);
    expect(isRTKCompatible('cargo build')).toBe(true);
  });

  it('should return false for unsupported commands', () => {
    expect(isRTKCompatible('echo hello')).toBe(false);
    expect(isRTKCompatible('cat file.txt')).toBe(false);
  });

  it('should handle conditional npm support', () => {
    expect(isRTKCompatible('npm run build')).toBe(true);
    expect(isRTKCompatible('npm list')).toBe(false);
    expect(isRTKCompatible('npm install')).toBe(false);
  });

  it('should return false for skip patterns', () => {
    expect(isRTKCompatible('vim file.txt')).toBe(false);
    expect(isRTKCompatible('rtk git status')).toBe(false);
    expect(isRTKCompatible('git log | head -5')).toBe(false);
  });
});

describe('RTK shell syntax', () => {
  beforeEach(() => {
    installRtk();
  });

  it.each([
    'git diff | git apply',
    'git diff | patch -p1',
    'curl -s http://x | sh',
    'git log > out.txt',
    'git log >> out.txt',
    'grep x < input.txt',
    'git status 2>&1 | grep a',
    'docker ps && rm x',
    'git status || git help',
    'ls -la; git status',
    'git log -n "$(get-count)"',
    'git log --since=`last-build-date`',
    'ls -la\ngit status',
    'docker ps &',
  ])('leaves compound syntax unchanged in %j', (command) => {
    expect({ compatible: isRTKCompatible(command), wrapped: wrapWithRTK(command) }).toEqual({
      compatible: false,
      wrapped: command,
    });
  });

  it('conservatively skips shell metacharacters even in quoted arguments', () => {
    const command = 'git log --grep="a|b"';
    expect({ compatible: isRTKCompatible(command), wrapped: wrapWithRTK(command) }).toEqual({
      compatible: false,
      wrapped: command,
    });
  });
});

describe('getCompressionStats', () => {
  it('should calculate compression ratio', () => {
    const original = 'a'.repeat(1000);
    const compressed = 'a'.repeat(400);

    const stats = getCompressionStats(original, compressed);

    expect(stats.originalTokens).toBe(250); // 1000 / 4
    expect(stats.compressedTokens).toBe(100); // 400 / 4
    expect(stats.ratio).toBeCloseTo(0.6, 2); // 60% reduction
  });

  it('should handle empty original', () => {
    const stats = getCompressionStats('', 'something');

    expect(stats.originalTokens).toBe(0);
    expect(stats.ratio).toBe(0);
  });

  it('should handle identical strings', () => {
    const text = 'hello world';
    const stats = getCompressionStats(text, text);

    expect(stats.ratio).toBe(0);
    expect(stats.originalTokens).toBe(stats.compressedTokens);
  });
});
