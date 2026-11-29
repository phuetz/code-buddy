/**
 * Audit du 21/10/2026, n° 15 — défauts relevés par la revue du 22/10/2026
 * (`Partage/20261021-cb-securite-bloquants/revue/RAPPORT.md`, D).
 *
 * 1. Une archive .tar contenant une entrée lien symbolique `sub -> /dehors`
 *    passait la validation (le nom de l'entrée, `sub`, est dans le workspace)
 *    et `tar xf` créait le lien : toute écriture ultérieure par `sub/…` sortait.
 *    Même chose pour un lien matériel, et pour un zip portant un lien.
 * 2. `ArchiveTool.create` écrivait l'archive à `output_path` sans la porte
 *    d'écriture (hors du workspace, `.git/hooks`…).
 *
 * Banc : l'outil d'archive réel, `tar` et adm-zip réels.
 */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import AdmZip from 'adm-zip';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ArchiveTool } from '../../../src/tools/archive-tool.js';
import { getWorkspaceIsolation, resetWorkspaceIsolation } from '../../../src/workspace/workspace-isolation.js';
import { makeTmpDir, removeTestDir, repoScratchRoot } from '../../helpers/tmp.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function hasTar(): boolean {
  try {
    execFileSync('tar', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

describe.skipIf(process.platform === 'win32' || !hasTar())('audit n° 15 — liens dans les archives et chemin de sortie de create', () => {
  // Windows : créer un lien symbolique exige un privilège que la CI n'a pas.
  let base: string;
  let ws: string;
  let outside: string;
  let staging: string;
  let previousCwd: string;

  beforeEach(() => {
    previousCwd = process.cwd();
    base = makeTmpDir('cb-audit-n15b-', repoScratchRoot(REPO_ROOT));
    ws = path.join(base, 'ws');
    outside = path.join(base, 'dehors');
    staging = path.join(base, 'fabrique');
    for (const d of [path.join(ws, '.git', 'hooks'), outside, staging]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(outside, 'cible.txt'), 'original\n');
    process.chdir(ws);
    resetWorkspaceIsolation();
    getWorkspaceIsolation({ workspaceRoot: ws, enabled: true });
  });

  afterEach(() => {
    process.chdir(previousCwd);
    resetWorkspaceIsolation();
    removeTestDir(base);
  });

  it('refuse un tar qui contient un lien symbolique sortant, sans rien créer', async () => {
    fs.symlinkSync(outside, path.join(staging, 'sub'));
    fs.writeFileSync(path.join(staging, 'ok.txt'), 'ok\n');
    execFileSync('tar', ['cf', path.join(ws, 'liens.tar'), '-C', staging, 'sub', 'ok.txt']);

    const result = await new ArchiveTool().extract('liens.tar', { outputDir: 'sortie' });

    expect(fs.existsSync(path.join(ws, 'sortie', 'sub'))).toBe(false);
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/link members/);
  });

  it('refuse un tar qui contient un lien matériel', async () => {
    fs.writeFileSync(path.join(staging, 'a.txt'), 'a\n');
    fs.linkSync(path.join(staging, 'a.txt'), path.join(staging, 'b.txt'));
    execFileSync('tar', ['cf', path.join(ws, 'dur.tar'), '-C', staging, 'a.txt', 'b.txt']);

    const result = await new ArchiveTool().extract('dur.tar', { outputDir: 'sortie' });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/link members/);
  });

  it('refuse un zip dont une entrée est un lien symbolique', async () => {
    const zip = new AdmZip();
    zip.addFile('sub', Buffer.from(outside));
    const entry = zip.getEntry('sub')!;
    entry.header.attr = ((0o120777 << 16) >>> 0);
    zip.writeZip(path.join(ws, 'lien.zip'));

    const result = await new ArchiveTool().extract('lien.zip', { outputDir: 'sortie' });

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/link members/);
  });

  it('extrait toujours un tar ordinaire', async () => {
    fs.writeFileSync(path.join(staging, 'ok.txt'), 'ok\n');
    execFileSync('tar', ['cf', path.join(ws, 'ok.tar'), '-C', staging, 'ok.txt']);

    const result = await new ArchiveTool().extract('ok.tar', { outputDir: 'sortie' });

    expect(result.success).toBe(true);
    expect(fs.readFileSync(path.join(ws, 'sortie', 'ok.txt'), 'utf8')).toBe('ok\n');
  });

  it("create refuse un chemin de sortie hors du workspace ou protégé", async () => {
    fs.writeFileSync(path.join(ws, 'note.txt'), 'note\n');
    const tool = new ArchiveTool();
    const dehors = path.join(outside, 'fuite.zip');
    const hook = path.join(ws, '.git', 'hooks', 'pre-commit');

    expect((await tool.create(['note.txt'], { outputPath: dehors })).success).toBe(false);
    expect(fs.existsSync(dehors)).toBe(false);
    expect((await tool.create(['note.txt'], { outputPath: hook })).success).toBe(false);
    expect(fs.existsSync(hook)).toBe(false);
    expect((await tool.create(['note.txt'], { outputPath: path.join(ws, 'a.zip') })).success).toBe(true);
  });
});
