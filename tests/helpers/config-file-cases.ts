import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { logger } from '../../src/utils/logger.js';
import { makeTmpDir, removeTestDir } from './tmp.js';

const symlinkProbe = makeTmpDir('config-file-symlink-probe-');
export const windowsSymlinkDenied = (() => {
  try {
    fs.symlinkSync(path.join(symlinkProbe, 'absent'), path.join(symlinkProbe, 'link'), 'file');
    return false;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES')) return true;
    throw error;
  }
})();

afterAll(() => {
  if (process.env.CODEBUDDY_KEEP_QA_ARTIFACTS !== 'true') removeTestDir(symlinkProbe);
});

interface ConfigFileCases<T> {
  name: string;
  fixture: (dir: string) => { file: string; read: () => T | Promise<T> };
  fileSystem?: Pick<typeof fs, 'readFileSync'>;
  validText: string;
  truncatedText: string;
  fallback: T;
  loaded: T;
}

export function testConfigFileCases<T>(cases: ConfigFileCases<T>): void {
  describe(cases.name, () => {
    let root: string | undefined;

    afterEach(() => {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
      vi.unstubAllEnvs();
      if (process.env.CODEBUDDY_KEEP_QA_ARTIFACTS !== 'true') removeTestDir(root);
    });

    async function check(
      prepare: (file: string) => void,
      expected: T = cases.fallback,
      warnings = 1,
    ): Promise<void> {
      root = makeTmpDir('config-file-cases-');
      const { file, read } = cases.fixture(path.join(root, 'réglages et profils'));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      prepare(file);
      const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
      expect(await read()).toEqual(expected);
      expect(warn).toHaveBeenCalledTimes(warnings);
    }

    it.skipIf(windowsSymlinkDenied)('falls back and warns once for a broken symlink', async () => {
      await check(file => fs.symlinkSync(`${file}.absent`, file, 'file'));
    });

    it('falls back and warns once for an empty file', async () => {
      await check(file => fs.writeFileSync(file, ''));
    });

    it('falls back and warns once for a truncated file', async () => {
      await check(file => fs.writeFileSync(file, cases.truncatedText));
    });

    it('falls back and warns once when reading is denied', async () => {
      await check(file => {
        fs.writeFileSync(file, cases.validText);
        const fileSystem = cases.fileSystem ?? fs;
        const readFileSync = fileSystem.readFileSync;
        vi.spyOn(fileSystem, 'readFileSync').mockImplementation((target, options) => {
          if (target === file) {
            throw Object.assign(new Error('Read denied for fixture'), { code: 'EACCES', path: file });
          }
          return readFileSync(target, options);
        });
        syncBuiltinESMExports();
      });
    });

    it('loads a valid file at a path with accents and spaces without warning', async () => {
      await check(file => fs.writeFileSync(file, cases.validText), cases.loaded, 0);
    });
  });
}
