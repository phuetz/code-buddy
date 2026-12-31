/**
 * Clé AES par installation pour les stores chiffrés de Cowork.
 *
 * Le trousseau du système (safeStorage) enveloppe une clé aléatoire. Sans
 * trousseau, la même clé reste dans un fichier local 0600 : plus faible,
 * mais l'ancien store reste lisible. Une enveloppe déjà posée n'est jamais
 * remplacée par une clé neuve si on ne peut pas la déchiffrer.
 *
 * @module main/utils/store-key-material
 */

import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import * as electron from 'electron';
import { getLegacyDerivedKeyHexes } from './store-encryption';

export const STORE_KEY_FILE_MAGIC = 'CBK1';
export const STORE_KEY_FILE_VERSION = 1;
export const STORE_KEY_MODE_SAFE_STORAGE = 1;
export const STORE_KEY_MODE_LOCAL_FILE = 2;

/** Anciennes clés littérales, conservées seulement pour relire un store déjà écrit. */
export const STORE_KEY_SCOPES = {
  config: {
    id: 'config',
    previousStableKey: 'open-cowork-config-stable-v1',
    legacyLiteral: 'open-cowork-config-v1',
    legacySeed: 'open-cowork-config-v1',
    salt: 'open-cowork-config-salt',
  },
  remote: {
    id: 'remote',
    previousStableKey: 'open-cowork-remote-stable-v1',
    legacyLiteral: 'open-cowork-remote-v1',
    legacySeed: 'open-cowork-remote-v1',
    salt: 'open-cowork-remote-salt',
  },
  remoteBackend: {
    id: 'remote-backend',
    previousStableKey: 'open-cowork-remote-backend-stable-v1',
    legacyLiteral: 'open-cowork-remote-backend-v1',
    legacySeed: 'open-cowork-remote-backend-v1',
    salt: 'open-cowork-remote-backend-salt',
  },
} as const;

export type StoreKeyScope = keyof typeof STORE_KEY_SCOPES;
export type StoreKeySource = 'safe-storage' | 'local-file';

export class StoreKeyUnwrapError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StoreKeyUnwrapError';
  }
}

/** Le store est touché avant `app.whenReady()`. Le trousseau n'est pas encore disponible. */
export class StoreNotReadyError extends Error {
  constructor() {
    super('Encrypted store opens only after the app is ready');
    this.name = 'StoreNotReadyError';
  }
}

export interface SafeStorageLike {
  isEncryptionAvailable: () => boolean;
  encryptString: (plain: string) => Buffer;
  decryptString: (encrypted: Buffer) => string;
}

export interface OpenEncryptedStoreKeysOptions {
  scope: StoreKeyScope;
  moduleDirname: string;
  userDataDir?: string;
  /** `null` force le repli fichier. `undefined` interroge Electron. */
  safeStorage?: SafeStorageLike | null;
}

export interface OpenEncryptedStoreKeysResult {
  stableKey: string;
  legacyKeys: string[];
  source: StoreKeySource;
}

interface ElectronAppLike {
  getPath?: (name: string) => string;
  isReady?: () => boolean;
}

interface ElectronNamespace {
  app?: ElectronAppLike;
  safeStorage?: SafeStorageLike;
  default?: {
    app?: ElectronAppLike;
    safeStorage?: SafeStorageLike;
  };
}

function electronNamespace(): ElectronNamespace {
  return electron as unknown as ElectronNamespace;
}

export function resolveStoreUserDataDir(): string {
  try {
    const mod = electronNamespace();
    const app = mod.app ?? mod.default?.app;
    const userData = app?.getPath?.('userData');
    if (typeof userData === 'string' && userData.trim()) return userData;
  } catch {
    // Electron indisponible : repli sous le home du processus.
  }
  return path.join(homedir(), '.config', 'open-cowork');
}

function ambientSafeStorage(): SafeStorageLike | null {
  try {
    const mod = electronNamespace();
    return mod.safeStorage ?? mod.default?.safeStorage ?? null;
  } catch {
    // Un mock de test sans export safeStorage lève à la lecture.
    return null;
  }
}

/**
 * `safeStorage` répond faux tant que l'application n'est pas prête.
 * Sans `app.isReady` (test ou script), il n'y a pas cette fenêtre.
 */
export function isEncryptedStoreAppReady(): boolean {
  try {
    const mod = electronNamespace();
    const app = mod.app ?? mod.default?.app;
    if (typeof app?.isReady !== 'function') return true;
    return app.isReady() === true;
  } catch {
    return true;
  }
}

function resolveSafeStorage(injected: SafeStorageLike | null | undefined): SafeStorageLike | null {
  if (injected === null) return null;
  const candidate = injected ?? ambientSafeStorage();
  if (!candidate) return null;
  if (typeof candidate.isEncryptionAvailable !== 'function') return null;
  if (typeof candidate.encryptString !== 'function' || typeof candidate.decryptString !== 'function') {
    return null;
  }
  try {
    if (!candidate.isEncryptionAvailable()) return null;
  } catch {
    return null;
  }
  return candidate;
}

function keyFilePath(userDataDir: string, scopeId: string): string {
  return path.join(userDataDir, 'store-keys', `${scopeId}.bin`);
}

function assertHexKey(value: string): string {
  if (!/^[0-9a-f]{64}$/i.test(value)) {
    throw new StoreKeyUnwrapError('Store key material is not a 32-byte hex key');
  }
  return value.toLowerCase();
}

function readEnvelope(file: string): { mode: number; payload: Buffer } {
  const buf = readFileSync(file);
  if (buf.length < 6 || buf.subarray(0, 4).toString('ascii') !== STORE_KEY_FILE_MAGIC) {
    throw new StoreKeyUnwrapError('Store key file is unreadable');
  }
  if (buf[4] !== STORE_KEY_FILE_VERSION) {
    throw new StoreKeyUnwrapError('Store key file version is unsupported');
  }
  const mode = buf[5];
  if (mode !== STORE_KEY_MODE_SAFE_STORAGE && mode !== STORE_KEY_MODE_LOCAL_FILE) {
    throw new StoreKeyUnwrapError('Store key file mode is unsupported');
  }
  return { mode: mode ?? STORE_KEY_MODE_LOCAL_FILE, payload: buf.subarray(6) };
}

function writeEnvelope(file: string, mode: number, payload: Buffer): void {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Windows n'a pas les bits POSIX.
  }
  const body = Buffer.concat([
    Buffer.from(STORE_KEY_FILE_MAGIC, 'ascii'),
    Buffer.from([STORE_KEY_FILE_VERSION, mode]),
    payload,
  ]);
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, body, { mode: 0o600 });
  try {
    chmodSync(temporary, 0o600);
  } catch {
    // Windows n'a pas les bits POSIX.
  }
  renameSync(temporary, file);
  try {
    chmodSync(file, 0o600);
  } catch {
    // Windows n'a pas les bits POSIX.
  }
}

function legacyKeysFor(scope: StoreKeyScope, moduleDirname: string): string[] {
  const spec = STORE_KEY_SCOPES[scope];
  return [
    spec.previousStableKey,
    spec.legacyLiteral,
    ...getLegacyDerivedKeyHexes({
      moduleDirname,
      stableSeed: spec.previousStableKey,
      legacySeed: spec.legacySeed,
      salt: spec.salt,
    }),
  ];
}

function unwrapExisting(
  file: string,
  safe: SafeStorageLike | null,
): { stableKey: string; source: StoreKeySource } {
  const envelope = readEnvelope(file);
  if (envelope.mode === STORE_KEY_MODE_SAFE_STORAGE) {
    if (!safe) {
      throw new StoreKeyUnwrapError('OS keychain is unavailable for an existing store key');
    }
    let plain: string;
    try {
      plain = safe.decryptString(envelope.payload);
    } catch (error) {
      throw new StoreKeyUnwrapError(
        error instanceof Error ? error.message : 'Failed to unwrap the store key',
      );
    }
    return { stableKey: assertHexKey(plain), source: 'safe-storage' };
  }

  const stableKey = assertHexKey(envelope.payload.toString('utf8'));
  if (!safe) return { stableKey, source: 'local-file' };
  writeEnvelope(file, STORE_KEY_MODE_SAFE_STORAGE, Buffer.from(safe.encryptString(stableKey)));
  return { stableKey, source: 'safe-storage' };
}

/**
 * Ouvre la clé stable de ce poste et les clés héritées qui permettent
 * encore de lire un store écrit avant la dérivation par installation.
 */
export function openEncryptedStoreKeys(
  options: OpenEncryptedStoreKeysOptions,
): OpenEncryptedStoreKeysResult {
  if (options.safeStorage === undefined && !isEncryptedStoreAppReady()) {
    throw new StoreNotReadyError();
  }
  const spec = STORE_KEY_SCOPES[options.scope];
  const userDataDir = options.userDataDir?.trim() || resolveStoreUserDataDir();
  const file = keyFilePath(userDataDir, spec.id);
  const safe = resolveSafeStorage(options.safeStorage);
  const legacyKeys = legacyKeysFor(options.scope, options.moduleDirname);

  if (existsSync(file)) {
    const existing = unwrapExisting(file, safe);
    return { ...existing, legacyKeys };
  }

  const stableKey = randomBytes(32).toString('hex');
  if (safe) {
    writeEnvelope(file, STORE_KEY_MODE_SAFE_STORAGE, Buffer.from(safe.encryptString(stableKey)));
    return { stableKey, legacyKeys, source: 'safe-storage' };
  }
  writeEnvelope(file, STORE_KEY_MODE_LOCAL_FILE, Buffer.from(stableKey, 'utf8'));
  return { stableKey, legacyKeys, source: 'local-file' };
}
