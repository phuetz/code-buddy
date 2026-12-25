/**
 * Défaut 6, reprise — safeStorage est indisponible tant que l'application
 * n'est pas prête. Les stores chiffrés ne doivent ni s'ouvrir ni interroger
 * le trousseau avant ce moment, puis relire la même clé au redémarrage.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  ready: false,
  keychain: false,
  checks: 0,
  userData: '',
}));

vi.mock('electron', () => {
  const mask = (bytes: Buffer): Buffer => {
    const out = Buffer.alloc(bytes.length);
    for (let index = 0; index < bytes.length; index += 1) {
      out[index] = (bytes[index] ?? 0) ^ 0x5a;
    }
    return out;
  };
  const safeStorage = {
    isEncryptionAvailable: () => {
      state.checks += 1;
      return state.ready && state.keychain;
    },
    encryptString: (plain: string) => mask(Buffer.from(plain, 'utf8')),
    decryptString: (encrypted: Buffer) => mask(Buffer.from(encrypted)).toString('utf8'),
  };
  const app = {
    isReady: () => state.ready,
    whenReady: () => Promise.resolve(),
    getName: () => 'open-cowork-test',
    getVersion: () => '0.0.0-test',
    getPath: () => state.userData,
  };
  const ipcMain = { on() {}, handle() {} };
  const shell = { openPath: async () => '' };
  const electron = { app, ipcMain, shell, safeStorage };
  return { app, ipcMain, shell, safeStorage, default: electron };
});

vi.mock('../src/main/utils/logger', () => ({
  log: () => {},
  logWarn: () => {},
  logError: () => {},
}));

import {
  STORE_KEY_MODE_LOCAL_FILE,
  STORE_KEY_MODE_SAFE_STORAGE,
} from '../src/main/utils/store-key-material';

const dirs: string[] = [];
const coworkRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const MARKER = 'lifecycle-marker';

function keyFile(scopeId: string): string {
  return join(state.userData, 'store-keys', `${scopeId}.bin`);
}

function modeOf(scopeId: string): number {
  const bytes = readFileSync(keyFile(scopeId));
  return bytes[5] ?? -1;
}

async function loadStores() {
  const config = await import('../src/main/config/config-store');
  const remote = await import('../src/main/remote/remote-config-store');
  const backend = await import('../src/main/remote-backend/remote-backend-config-store');
  return {
    configStore: config.configStore,
    remoteConfigStore: remote.remoteConfigStore,
    remoteBackendConfigStore: backend.remoteBackendConfigStore,
  };
}

describe('ouverture des stores après app ready', () => {
  beforeEach(() => {
    state.ready = false;
    state.keychain = false;
    state.checks = 0;
    state.userData = mkdtempSync(join(tmpdir(), 'cowork-store-ready-'));
    dirs.push(state.userData);
    vi.resetModules();
  });

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    vi.resetModules();
  });

  it("n'interroge pas le trousseau avant ready, enveloppe ensuite, et relit au redémarrage", async () => {
    const first = await loadStores();

    expect(state.checks).toBe(0);
    expect(existsSync(keyFile('config'))).toBe(false);
    expect(existsSync(keyFile('remote'))).toBe(false);
    expect(existsSync(keyFile('remote-backend'))).toBe(false);
    expect(() => first.remoteBackendConfigStore.getConfig()).toThrow(/after the app is ready/);
    expect(state.checks).toBe(0);

    state.ready = true;
    state.keychain = true;
    first.configStore.getPath();
    first.remoteConfigStore.getPath();
    first.remoteBackendConfigStore.setConfig({
      url: 'https://example.com',
      token: MARKER,
      autoConnect: false,
    });

    expect(modeOf('config')).toBe(STORE_KEY_MODE_SAFE_STORAGE);
    expect(modeOf('remote')).toBe(STORE_KEY_MODE_SAFE_STORAGE);
    expect(modeOf('remote-backend')).toBe(STORE_KEY_MODE_SAFE_STORAGE);
    expect(state.checks).toBe(3);

    state.ready = false;
    state.keychain = true;
    state.checks = 0;
    vi.resetModules();
    const restarted = await loadStores();
    expect(state.checks).toBe(0);
    expect(() => restarted.remoteBackendConfigStore.getConfig()).toThrow(/after the app is ready/);
    expect(modeOf('remote-backend')).toBe(STORE_KEY_MODE_SAFE_STORAGE);

    state.ready = true;
    expect(restarted.remoteBackendConfigStore.getConfig().token).toBe(MARKER);
    expect(modeOf('remote-backend')).toBe(STORE_KEY_MODE_SAFE_STORAGE);
  });

  it('sans trousseau après ready, garde le fichier local et le ré-enveloppe quand le trousseau arrive', async () => {
    const first = await loadStores();
    expect(state.checks).toBe(0);
    expect(existsSync(keyFile('remote-backend'))).toBe(false);

    state.ready = true;
    state.keychain = false;
    first.remoteBackendConfigStore.setConfig({
      url: 'https://example.com',
      token: MARKER,
      autoConnect: true,
    });
    expect(modeOf('remote-backend')).toBe(STORE_KEY_MODE_LOCAL_FILE);

    state.ready = false;
    state.checks = 0;
    vi.resetModules();
    const second = await loadStores();
    expect(state.checks).toBe(0);
    expect(modeOf('remote-backend')).toBe(STORE_KEY_MODE_LOCAL_FILE);

    state.ready = true;
    state.keychain = true;
    expect(second.remoteBackendConfigStore.getConfig().token).toBe(MARKER);
    expect(modeOf('remote-backend')).toBe(STORE_KEY_MODE_SAFE_STORAGE);

    state.ready = false;
    state.checks = 0;
    vi.resetModules();
    const third = await loadStores();
    expect(state.checks).toBe(0);
    expect(() => third.remoteBackendConfigStore.getConfig()).toThrow(/after the app is ready/);

    state.ready = true;
    expect(third.remoteBackendConfigStore.getConfig().token).toBe(MARKER);
  });

  it("n'applique la config enregistrée qu'une fois l'application prête", () => {
    const source = readFileSync(join(coworkRoot, 'src/main/index.ts'), 'utf8');
    const readyAt = source.indexOf('.whenReady()');
    const applyAt = source.indexOf('Applying saved configuration');
    expect(readyAt).toBeGreaterThan(-1);
    expect(applyAt).toBeGreaterThan(readyAt);
  });
});
