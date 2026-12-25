import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProjectSecretsService, REDACTED } from '../src/main/studio/project-secrets-service';

let base: string;
beforeEach(async () => { base = await fs.mkdtemp(path.join(tmpdir(), 'scan-policy-')); });
afterEach(async () => { vi.restoreAllMocks(); await fs.rm(base, { recursive: true, force: true }); });

describe('la découverte des fichiers secrets exige une politique explicite', () => {
  it('sans politique, masque le coffre mais ne parcourt aucun cwd', async () => {
    const root = path.join(base, 'project'); await fs.mkdir(root);
    await fs.writeFile(path.join(root, '.env.local'), 'UNKNOWN=QA_unknown_not_a_real_credential\n');
    const service = new ProjectSecretsService({ storeDir: path.join(base, 'vault') });
    expect((await service.set(root, 'KNOWN', 'QA_vault_not_a_real_credential')).ok).toBe(true);
    const scan = vi.spyOn(fs, 'readdir');
    expect(await service.redact(root, 'QA_vault_not_a_real_credential')).toEqual({ ok: true, data: REDACTED });
    expect(scan).not.toHaveBeenCalled();
  });

  it('même explicitement listé, le dossier temporaire global n’est pas exploré', async () => {
    const root = tmpdir();
    const service = new ProjectSecretsService({ storeDir: path.join(base, 'vault'), trustedRoots: () => [root] });
    const scan = vi.spyOn(fs, 'readdir').mockResolvedValue([]);
    expect(await service.redact(root, 'Question publique')).toEqual({ ok: true, data: 'Question publique' });
    expect(scan).not.toHaveBeenCalled();
  });

  it('une politique présente mais refusant le projet ne déclenche aucune exploration', async () => {
    const root = path.join(base, 'project'); await fs.mkdir(root);
    const service = new ProjectSecretsService({ storeDir: path.join(base, 'vault'), trustedRoots: () => [] });
    const scan = vi.spyOn(fs, 'readdir');
    expect((await service.redact(root, 'Question')).ok).toBe(false);
    expect(scan).not.toHaveBeenCalled();
  });

  it('ne descend pas dans un lien de dossier et ne lit pas un fichier lié hors du projet', async () => {
    const root = path.join(base, 'project'); const outside = path.join(base, 'outside');
    await fs.mkdir(root); await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, '.env'), 'KEY=QA_outside_not_a_real_credential\n');
    await fs.symlink(outside, path.join(root, 'linked-directory'), 'dir');
    await fs.symlink(path.join(outside, '.env'), path.join(root, '.env.link'));
    await fs.symlink('missing', path.join(root, '.env.broken'));
    const read = vi.spyOn(fs, 'readFile'); const scan = vi.spyOn(fs, 'readdir');
    const service = new ProjectSecretsService({ storeDir: path.join(base, 'vault'), trustedRoots: () => [root] });
    expect(await service.redact(root, 'Question publique')).toEqual({ ok: true, data: 'Question publique' });
    expect(read.mock.calls.some(([file]) => String(file).includes('outside') || String(file).endsWith('.env.link'))).toBe(false);
    expect(scan.mock.calls.map(([file]) => String(file))).toEqual([root]);
  });
});
