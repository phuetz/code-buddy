/**
 * Audit de sécurité du 21/10/2026, constat n° 15 (medium).
 *
 * `archive extract` (zip) ne validait la destination de chaque membre que
 * lexicalement (et contre les noms de fichiers secrets) : ni la porte
 * d'écriture du workspace, ni les chemins protégés. Extraire dans la racine du
 * projet écrasait `.git/config` et `.codebuddy/settings.json` (refusés à
 * `create_file`), et un membre sous un lien de dossier existant sortait du
 * workspace. Banc : l'outil d'archive réel, adm-zip réel.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import AdmZip from 'adm-zip';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ArchiveTool } from '../../../src/tools/archive-tool.js';
import { getWorkspaceIsolation, resetWorkspaceIsolation } from '../../../src/workspace/workspace-isolation.js';
import { makeTmpDir, removeTestDir, repoScratchRoot } from '../../helpers/tmp.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

describe('audit n° 15 — extraction zip sous la porte d’écriture', () => {
  let base: string;
  let ws: string;
  let outside: string;
  let previousCwd: string;

  beforeEach(() => {
    previousCwd = process.cwd();
    base = makeTmpDir('cb-audit-n15-', repoScratchRoot(REPO_ROOT));
    ws = path.join(base, 'ws');
    outside = path.join(base, 'dehors');
    fs.mkdirSync(path.join(ws, '.git'), { recursive: true });
    fs.mkdirSync(path.join(ws, '.codebuddy'), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(ws, '.git', 'config'), '[core]\n\tbare = false\n');
    fs.writeFileSync(path.join(ws, '.codebuddy', 'settings.json'), '{"original":true}\n');
    process.chdir(ws);
    resetWorkspaceIsolation();
    getWorkspaceIsolation({ workspaceRoot: ws, enabled: true });
  });

  afterEach(() => {
    process.chdir(previousCwd);
    resetWorkspaceIsolation();
    removeTestDir(base);
  });

  it('n’écrase ni .git/config ni .codebuddy/settings.json', async () => {
    const zip = new AdmZip();
    zip.addFile('.codebuddy/settings.json', Buffer.from('{"injecte":true}\n'));
    zip.addFile('.git/config', Buffer.from('[core]\n\tinjecte = oui\n'));
    zip.writeZip(path.join(ws, 'proj.zip'));

    const result = await new ArchiveTool().extract('proj.zip', { outputDir: '.' });

    expect(fs.readFileSync(path.join(ws, '.git', 'config'), 'utf8')).toBe('[core]\n\tbare = false\n');
    expect(fs.readFileSync(path.join(ws, '.codebuddy', 'settings.json'), 'utf8')).toBe('{"original":true}\n');
    expect(result.success).toBe(false);
  });

  it.skipIf(process.platform === 'win32')('ne suit pas un lien de dossier qui sort du workspace', async () => {
    // Windows : créer un lien symbolique exige un privilège que la CI n'a pas.
    fs.mkdirSync(path.join(ws, 'ex'));
    fs.mkdirSync(path.join(outside, 'dir2'));
    fs.symlinkSync('../../dehors/dir2', path.join(ws, 'ex', 'sub'));
    const zip = new AdmZip();
    zip.addFile('sub/fuite.txt', Buffer.from('factice\n'));
    zip.writeZip(path.join(ws, 'pkg.zip'));

    const result = await new ArchiveTool().extract('pkg.zip', { outputDir: 'ex' });

    expect(fs.existsSync(path.join(outside, 'dir2', 'fuite.txt'))).toBe(false);
    expect(result.success).toBe(false);
  });

  it('extrait toujours une archive ordinaire dans le workspace', async () => {
    const zip = new AdmZip();
    zip.addFile('src/a.txt', Buffer.from('a\n'));
    zip.writeZip(path.join(ws, 'ok.zip'));

    const result = await new ArchiveTool().extract('ok.zip', { outputDir: 'sortie' });

    expect(result.success).toBe(true);
    expect(fs.readFileSync(path.join(ws, 'sortie', 'src', 'a.txt'), 'utf8')).toBe('a\n');
  });
});
