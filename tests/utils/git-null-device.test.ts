import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { devNull } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { gitNullDevice } from '../../src/utils/git-safety.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

/** Lignes qui posent le device nul de Node ou un chemin POSIX en dur sur la config Git. */
function nullDeviceAssignments(text: string, file: string): string[] {
  return text.split('\n').flatMap((line, index) => {
    const trimmed = line.trimStart();
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('#')) return [];
    if (!/GIT_CONFIG_(GLOBAL|SYSTEM)/.test(line)) return [];
    if (file.endsWith('.py')) {
      return /\\\\\.\\nul|\/\/\.\/nul/.test(line) ? [`${index + 1}: device Windows refusé par Git`] : [];
    }
    if (/os\.devnull|os\.devNull|\bdevNull\b|'\/dev\/null'|"\/dev\/null"|\\\\\.\nul|\? 'NUL'|\? "NUL"/.test(line)) {
      return [`${index + 1}: ${line.trim()}`];
    }
    return [];
  });
}

function filesSettingGitConfig(): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name === 'dist' || name === '.git') continue;
      const full = path.join(dir, name);
      const info = statSync(full);
      if (info.isDirectory()) walk(full);
      else if (/\.(ts|js|mjs|cjs|py)$/.test(name)) {
        const text = readFileSync(full, 'utf8');
        if (text.includes('GIT_CONFIG_GLOBAL') || text.includes('GIT_CONFIG_SYSTEM')) found.push(full);
      }
    }
  };
  for (const dir of ['src', 'tests', 'scripts', 'cowork']) walk(path.join(root, dir));
  return found;
}

describe('gitNullDevice', () => {
  it('reads the platform at call time and never returns the rejected Windows device path', () => {
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform');
    try {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      expect(gitNullDevice()).toBe('NUL');
      Object.defineProperty(process, 'platform', { value: 'linux' });
      expect(gitNullDevice()).toBe('/dev/null');
    } finally {
      if (descriptor) Object.defineProperty(process, 'platform', descriptor);
    }
    expect(gitNullDevice()).toBe(process.platform === 'win32' ? 'NUL' : '/dev/null');
    expect(gitNullDevice()).not.toBe('\\\\.\\nul');
  });

  it('is a config path Git can open for GIT_CONFIG_GLOBAL and GIT_CONFIG_SYSTEM', () => {
    const stdout = execFileSync('git', ['--version'], {
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: gitNullDevice(),
        GIT_CONFIG_SYSTEM: gitNullDevice(),
        GIT_CONFIG_NOSYSTEM: '1',
      },
      encoding: 'utf8',
    });
    expect(stdout).toMatch(/^git version /);
  });

  it('is how every null-device assignment of GIT_CONFIG_GLOBAL or GIT_CONFIG_SYSTEM is written', () => {
    const offenders = filesSettingGitConfig().flatMap((file) => {
      if (file.endsWith(`${path.sep}git-null-device.test.ts`)) return [];
      return nullDeviceAssignments(readFileSync(file, 'utf8'), file).map((line) => `${path.relative(root, file)}:${line}`);
    });
    expect(offenders).toEqual([]);
  });

  it('rejects Node devNull as a Git config path on Windows', () => {
    if (process.platform !== 'win32') {
      expect(devNull).toBe('/dev/null');
      return;
    }
    expect(devNull).toBe('\\\\.\\nul');
    expect(() => execFileSync('git', ['--version'], {
      env: { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1' },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })).toThrow(/unable to access/i);
  });
});
