/**
 * Défaut 8 — verify/restore ne collent plus le chemin dans une chaîne
 * redécoupée sur les espaces, et refusent un jeton qui commence par « - ».
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadCoreModule } from '../src/main/utils/core-loader';
import { restoreBackupForReview, verifyBackupForReview } from '../src/main/tools/backup-bridge';
import { handleBackup } from '@codebuddy/commands/handlers/backup-handlers.js';

vi.mock('../src/main/utils/core-loader', () => ({
  loadCoreModule: vi.fn(),
  resolveCoreEntry: vi.fn(),
}));

const mockedLoadCoreModule = vi.mocked(loadCoreModule);
const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cowork-backup-args-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  mockedLoadCoreModule.mockReset();
});

describe('backup path arguments', () => {
  it('passe verify et restore en tableau et refuse un jeton qui commence par un tiret', async () => {
    const calls: unknown[] = [];
    mockedLoadCoreModule.mockImplementation(async (modulePath: string) => {
      if (modulePath !== 'commands/handlers/backup-handlers.js') return null;
      return {
        handleBackup: async (args: unknown) => {
          calls.push(args);
          return { handled: true, response: 'ok' };
        },
      };
    });

    const attack = `${join(tempDir(), 'lot.tar')} --confirm --home`;
    const verify = await verifyBackupForReview(attack);
    const restore = await restoreBackupForReview('--confirm');

    expect(verify.ok).toBe(false);
    expect(restore.ok).toBe(false);
    expect(calls).toEqual([]);

    const plain = join(tempDir(), 'lot.tar');
    const accepted = await verifyBackupForReview(plain);
    expect(accepted.ok).toBe(true);
    expect(calls).toEqual([['verify', plain]]);
  });

  it('découpe encore une commande texte du CLI', async () => {
    const result = await handleBackup('verify');
    expect(result.handled).toBe(true);
    expect(result.response ?? '').toContain('Usage: backup verify');
  });

  it('garde un chemin à espaces comme un seul argument de verify', async () => {
    const dir = tempDir();
    const file = join(dir, 'mon dossier', 'lot.tar');
    const result = await handleBackup(['verify', file]);
    expect(result.handled).toBe(true);
    expect(result.response ?? '').toContain(join('mon dossier', 'lot.tar'));
    expect(result.response ?? '').not.toContain('--confirm');
  });
});
