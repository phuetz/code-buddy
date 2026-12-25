/**
 * Audit de sécurité du 21/10/2026, constat n° 5 (high).
 *
 * L'outil `export` au format pdf interpolait le chemin de sortie fourni par le
 * modèle dans une chaîne shell (`execSync(\`wkhtmltopdf "…" "…"\`)`), hors du
 * validateur bash, du bac à sable et de l'approbation bash. Un chemin
 * `report$(touch marker).pdf` exécutait `touch` même sans wkhtmltopdf installé
 * (le shell évalue la substitution avant de chercher le binaire).
 *
 * Banc : l'outil réel, le vrai `child_process`, un témoin dans un dossier jetable.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ExportTool } from '../../../src/tools/export-tool.js';
import { resetWorkspaceIsolation } from '../../../src/workspace/workspace-isolation.js';
import { makeTmpDir, removeTestDir, repoScratchRoot } from '../../helpers/tmp.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

describe('audit n° 5 — export pdf sans shell', () => {
  let workspace: string;
  let previousCwd: string;

  beforeEach(() => {
    previousCwd = process.cwd();
    // Hors de /tmp : les dossiers temporaires sont inscriptibles par conception.
    workspace = makeTmpDir('cb-audit-n05-', repoScratchRoot(REPO_ROOT));
    process.chdir(workspace);
    resetWorkspaceIsolation();
  });

  afterEach(async () => {
    process.chdir(previousCwd);
    resetWorkspaceIsolation();
    removeTestDir(workspace);
  });

  // `$(…)` est une substitution POSIX ; cmd.exe a une autre syntaxe d'injection.
  it.skipIf(process.platform === 'win32')(
    "n'évalue pas une substitution de commande placée dans output_path",
    async () => {
      const marker = path.join(workspace, 'n05-marker');
      const result = await new ExportTool().exportConversation(
        [{ role: 'user', content: 'factice' }],
        { format: 'pdf', outputPath: 'report$(touch n05-marker).pdf' },
      );

      expect(fs.existsSync(marker)).toBe(false);
      // Sans wkhtmltopdf, l'export retombe sur le HTML : il doit rester utilisable.
      expect(result.success).toBe(true);
    },
  );

  it('refuse un chemin de sortie hors du workspace', async () => {
    const outside = path.join(path.dirname(workspace), `${path.basename(workspace)}-dehors.md`);
    const result = await new ExportTool().exportConversation(
      [{ role: 'user', content: 'factice' }],
      { format: 'markdown', outputPath: outside },
    );

    expect(result.success).toBe(false);
    expect(fs.existsSync(outside)).toBe(false);
  });

  it('refuse un chemin de sortie protégé du projet (.git/hooks)', async () => {
    fs.mkdirSync(path.join(workspace, '.git', 'hooks'), { recursive: true });
    const hook = path.join(workspace, '.git', 'hooks', 'pre-commit');
    const result = await new ExportTool().exportConversation(
      [{ role: 'user', content: 'factice' }],
      { format: 'txt', outputPath: hook },
    );

    expect(result.success).toBe(false);
    expect(fs.existsSync(hook)).toBe(false);
  });
});
