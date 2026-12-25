/**
 * Chasse aux bogues du 09/11/2026 — zone config-utils.
 *
 * readJsonAtomicSync doit suivre la même règle que readJsonAtomic (MEM1, CLAUDE.md) :
 * une lecture vide, tronquée ou refusée par isValid replie sur la valeur par défaut
 * ET avertit une seule fois. Depuis fe219e7dcf, l'avertissement synchrone n'est émis
 * que pour un fichier vide : un fichier tronqué ou invalide replie en silence.
 */
import { mkdtemp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { logger } from '../../src/utils/logger.js';
import {
  readJsonAtomic,
  readJsonAtomicSync,
  resetAtomicReadWarningsForTests,
} from '../../src/utils/atomic-write.js';
import { removeTestDir } from '../helpers/tmp.js';

const isObject = (value: unknown): value is Record<string, unknown> =>
  Boolean(value && typeof value === 'object' && !Array.isArray(value));

describe('readJsonAtomicSync — fichier tronqué ou invalide', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'chasse-9nov-atomic-sync-'));
    resetAtomicReadWarningsForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    removeTestDir(tempDir);
  });

  it('témoin : la lecture async avertit une fois pour un JSON tronqué', async () => {
    const target = join(tempDir, 'cost-config-async.json');
    await writeFile(target, '{"budgetLimit": 5,', 'utf8');
    const warn = vi.spyOn(logger, 'warn');

    await expect(readJsonAtomic(target, null)).resolves.toBeNull();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain(target);
  });

  it('avertit une fois avant de replier sur un JSON tronqué', async () => {
    const target = join(tempDir, 'cost-config.json');
    await writeFile(target, '{"budgetLimit": 5,', 'utf8');
    const warn = vi.spyOn(logger, 'warn');

    expect(readJsonAtomicSync(target, null)).toBeNull();
    expect(readJsonAtomicSync(target, null)).toBeNull();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain(target);
  });

  it('avertit une fois avant de replier sur une valeur refusée par isValid', async () => {
    const target = join(tempDir, 'cost-config-array.json');
    await writeFile(target, '[1, 2, 3]\n', 'utf8');
    const warn = vi.spyOn(logger, 'warn');

    expect(readJsonAtomicSync(target, null, { isValid: isObject })).toBeNull();

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toContain(target);
  });

  it('reste silencieux quand le fichier est simplement absent', () => {
    const target = join(tempDir, 'absent.json');
    const warn = vi.spyOn(logger, 'warn');

    expect(readJsonAtomicSync(target, null)).toBeNull();

    expect(warn).not.toHaveBeenCalled();
  });
});
