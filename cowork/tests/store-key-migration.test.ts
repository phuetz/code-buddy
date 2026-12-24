/**
 * Migration de la clé partagée vers une clé par installation.
 * Le trousseau absent retombe sur un fichier 0600, sans régénérer une clé
 * déjà enveloppée qu'on ne sait pas ouvrir.
 */
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Store from 'electron-store';

const seen = vi.hoisted(() => ({ userData: '' }));

vi.mock('electron', () => {
  const app = {
    isReady: () => true,
    getName: () => 'open-cowork-test',
    getVersion: () => '0.0.0-test',
    getPath: () => seen.userData,
  };
  const ipcMain = { on() {}, handle() {} };
  const shell = { openPath: async () => '' };
  return { app, ipcMain, shell, default: { app, ipcMain, shell } };
});

import { createEncryptedStoreWithKeyRotation } from '../src/main/utils/store-encryption';
import {
  STORE_KEY_MODE_LOCAL_FILE,
  STORE_KEY_MODE_SAFE_STORAGE,
  STORE_KEY_SCOPES,
  StoreKeyUnwrapError,
  openEncryptedStoreKeys,
  type SafeStorageLike,
} from '../src/main/utils/store-key-material';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-store-migrate-'));
  dirs.push(dir);
  seen.userData = dir;
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeSafeStorage(): SafeStorageLike {
  const mask = (bytes: Buffer): Buffer => {
    const out = Buffer.alloc(bytes.length);
    for (let index = 0; index < bytes.length; index += 1) {
      out[index] = (bytes[index] ?? 0) ^ 0x5a;
    }
    return out;
  };
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain: string) => mask(Buffer.from(plain, 'utf8')),
    decryptString: (encrypted: Buffer) => mask(Buffer.from(encrypted)).toString('utf8'),
  };
}

describe('migration de la clé de store', () => {
  it('relit un store écrit avec l ancienne clé stable, puis le réécrit', () => {
    const userData = tempDir();
    const marker = 'kept-after-rotation';
    const legacy = new Store<{ marker: string }>({
      name: 'config',
      cwd: userData,
      encryptionKey: STORE_KEY_SCOPES.config.previousStableKey,
    });
    legacy.set('marker', marker);

    const keys = openEncryptedStoreKeys({
      scope: 'config',
      moduleDirname: userData,
      userDataDir: userData,
      safeStorage: null,
    });
    expect(keys.source).toBe('local-file');
    expect(keys.stableKey.startsWith('open-cowork-')).toBe(false);
    expect(keys.legacyKeys).toContain(STORE_KEY_SCOPES.config.previousStableKey);
    expect(keys.legacyKeys).toContain(STORE_KEY_SCOPES.config.legacyLiteral);

    const migrated = createEncryptedStoreWithKeyRotation<{ marker: string }>({
      stableKey: keys.stableKey,
      legacyKeys: keys.legacyKeys,
      storeOptions: { name: 'config', cwd: userData },
      logPrefix: '[store-key-test]',
    });
    expect(migrated.get('marker')).toBe(marker);

    const reread = new Store<{ marker: string }>({
      name: 'config',
      cwd: userData,
      encryptionKey: keys.stableKey,
    });
    expect(reread.get('marker')).toBe(marker);

    const keyFile = join(userData, 'store-keys', `${STORE_KEY_SCOPES.config.id}.bin`);
    if (process.platform !== 'win32') expect(statSync(keyFile).mode & 0o777).toBe(0o600);
    expect(readFileSync(keyFile)[5]).toBe(STORE_KEY_MODE_LOCAL_FILE);
  });

  it('réutilise la même clé au redémarrage', () => {
    const userData = tempDir();
    const first = openEncryptedStoreKeys({
      scope: 'remote',
      moduleDirname: userData,
      userDataDir: userData,
      safeStorage: null,
    });
    const second = openEncryptedStoreKeys({
      scope: 'remote',
      moduleDirname: userData,
      userDataDir: userData,
      safeStorage: null,
    });
    expect(second.stableKey).toBe(first.stableKey);
    expect(second.source).toBe('local-file');
  });

  it('enveloppe la clé avec safeStorage et ne la réécrit pas en clair', () => {
    const userData = tempDir();
    const safe = fakeSafeStorage();
    const opened = openEncryptedStoreKeys({
      scope: 'remoteBackend',
      moduleDirname: userData,
      userDataDir: userData,
      safeStorage: safe,
    });
    const keyFile = join(userData, 'store-keys', `${STORE_KEY_SCOPES.remoteBackend.id}.bin`);
    const bytes = readFileSync(keyFile);
    expect(opened.source).toBe('safe-storage');
    expect(bytes[5]).toBe(STORE_KEY_MODE_SAFE_STORAGE);
    expect(bytes.includes(Buffer.from(opened.stableKey, 'utf8'))).toBe(false);

    expect(() =>
      openEncryptedStoreKeys({
        scope: 'remoteBackend',
        moduleDirname: userData,
        userDataDir: userData,
        safeStorage: null,
      }),
    ).toThrow(StoreKeyUnwrapError);

    const again = openEncryptedStoreKeys({
      scope: 'remoteBackend',
      moduleDirname: userData,
      userDataDir: userData,
      safeStorage: safe,
    });
    expect(again.stableKey).toBe(opened.stableKey);
    expect(readFileSync(keyFile).equals(bytes)).toBe(true);
  });

  it('réenveloppe la clé fichier quand le trousseau devient disponible', () => {
    const userData = tempDir();
    const local = openEncryptedStoreKeys({
      scope: 'config',
      moduleDirname: userData,
      userDataDir: userData,
      safeStorage: null,
    });
    const wrapped = openEncryptedStoreKeys({
      scope: 'config',
      moduleDirname: userData,
      userDataDir: userData,
      safeStorage: fakeSafeStorage(),
    });
    const keyFile = join(userData, 'store-keys', `${STORE_KEY_SCOPES.config.id}.bin`);
    expect(wrapped.stableKey).toBe(local.stableKey);
    expect(wrapped.source).toBe('safe-storage');
    expect(readFileSync(keyFile).includes(Buffer.from(local.stableKey, 'utf8'))).toBe(false);
  });

  it('publie trois portées distinctes', () => {
    expect(Object.keys(STORE_KEY_SCOPES).sort()).toEqual(['config', 'remote', 'remoteBackend']);
    const ids = Object.values(STORE_KEY_SCOPES).map((scope) => scope.id);
    expect(new Set(ids).size).toBe(3);
  });
});
