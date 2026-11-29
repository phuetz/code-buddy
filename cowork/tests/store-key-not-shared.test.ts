/**
 * Défaut 6 — la clé stable des stores chiffrés ne doit plus être un littéral
 * identique pour toutes les installations.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const coworkRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

const STORE_FILES = [
  'src/main/config/config-store.ts',
  'src/main/remote/remote-config-store.ts',
  'src/main/remote-backend/remote-backend-config-store.ts',
] as const;

const seenKeys = vi.hoisted(() => ({
  values: [] as string[],
  userData: '',
}));

vi.mock('electron', () => {
  const app = {
    isReady: () => true,
    getName: () => 'open-cowork-test',
    getVersion: () => '0.0.0-test',
    getPath: (name: string) => (name === 'userData' ? seenKeys.userData : seenKeys.userData),
  };
  const ipcMain = { on() {}, handle() {} };
  const shell = { openPath: async () => '' };
  const electron = { app, ipcMain, shell };
  return { app, ipcMain, shell, default: electron };
});

vi.mock('../src/main/utils/store-encryption', async () => {
  const actual = await vi.importActual<typeof import('../src/main/utils/store-encryption')>(
    '../src/main/utils/store-encryption'
  );
  return {
    ...actual,
    createEncryptedStoreWithKeyRotation: (options: { stableKey: string }) => {
      seenKeys.values.push(options.stableKey);
      const data: Record<string, unknown> = {};
      return {
        get store() {
          return data;
        },
        set store(value: Record<string, unknown>) {
          Object.assign(data, value);
        },
        get: (key: string) => data[key],
        set: (key: string | Record<string, unknown>, value?: unknown) => {
          if (typeof key === 'string') data[key] = value;
          else Object.assign(data, key);
        },
        path: '/dev/null',
      };
    },
  };
});

vi.mock('../src/main/utils/logger', () => ({
  log: () => {},
  logWarn: () => {},
  logError: () => {},
}));

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';

describe('clé de store par installation', () => {
  beforeEach(() => {
    seenKeys.values = [];
    seenKeys.userData = mkdtempSync(join(tmpdir(), 'cowork-store-key-'));
    vi.resetModules();
  });

  it('ne fige plus stableKey sur un littéral partagé dans les trois stores', () => {
    for (const relativePath of STORE_FILES) {
      const source = readFileSync(join(coworkRoot, relativePath), 'utf8');
      expect(source, relativePath).not.toMatch(/stableKey:\s*['"]open-cowork-/);
    }
  });

  it('ouvre les trois stores avec des clés distinctes, hors littéral partagé', async () => {
    const config = await import('../src/main/config/config-store');
    const remote = await import('../src/main/remote/remote-config-store');
    const backend = await import('../src/main/remote-backend/remote-backend-config-store');
    config.configStore.getPath();
    remote.remoteConfigStore.getPath();
    backend.remoteBackendConfigStore.getConfig();

    expect(seenKeys.values).toHaveLength(3);
    for (const key of seenKeys.values) {
      expect(key.startsWith('open-cowork-')).toBe(false);
    }
    expect(new Set(seenKeys.values).size).toBe(3);
  });
});
