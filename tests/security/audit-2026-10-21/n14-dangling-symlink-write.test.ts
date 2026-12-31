/**
 * Audit de sécurité du 21/10/2026, constat n° 14 (medium).
 *
 * La validation d'une écriture vers un fichier absent remontait jusqu'au
 * premier ancêtre « existant » avec `fs.existsSync`, qui suit les liens : un
 * lien symbolique PENDANT (cible absente) passait pour une feuille absente du
 * workspace, puis l'écriture suivait le lien et créait sa cible ailleurs — hors
 * du workspace, ou sur un chemin protégé (`.git/hooks`). Un dépôt peut livrer
 * de tels liens (git les extrait tels quels).
 *
 * Banc : `create_file`, `apply_patch`, la porte MCP `--allow-write` réels.
 */
import { canCreateSymlink } from '../../setup/platform-fixtures.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TextEditorTool } from '../../../src/tools/text-editor.js';
import { applyPatchOps, parsePatch } from '../../../src/tools/apply-patch.js';
import { isConfinedTarget } from '../../../src/agent/workspace-confine.js';
import { ConfirmationService } from '../../../src/utils/confirmation-service.js';
import { getWorkspaceIsolation, resetWorkspaceIsolation } from '../../../src/workspace/workspace-isolation.js';
import { makeTmpDir, removeTestDir } from '../../helpers/tmp.js';

describe.skipIf(!canCreateSymlink())('audit n° 14 — écriture à travers un lien pendant', () => {
  let base: string;
  let ws: string;
  let outside: string;
  let previousCwd: string;

  beforeEach(() => {
    previousCwd = process.cwd();
    base = makeTmpDir('cb-audit-n14-');
    ws = path.join(base, 'ws');
    outside = path.join(base, 'dehors');
    fs.mkdirSync(path.join(ws, '.git', 'hooks'), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    fs.symlinkSync('../dehors/cree-dehors.txt', path.join(ws, 'a.md'));
    fs.symlinkSync('.git/hooks/post-commit', path.join(ws, 'b.txt'));
    fs.symlinkSync('../dehors/patch.txt', path.join(ws, 'c.txt'));
    fs.symlinkSync('../dehors/mcp.txt', path.join(ws, 'd.txt'));
    fs.symlinkSync('dedans.txt', path.join(ws, 'e.txt'));
    process.chdir(ws);
    resetWorkspaceIsolation();
    getWorkspaceIsolation({ workspaceRoot: ws, enabled: true });
    ConfirmationService.getInstance().setSessionFlag('fileOperations', true);
  });

  afterEach(() => {
    process.chdir(previousCwd);
    resetWorkspaceIsolation();
    ConfirmationService.getInstance().resetSession();
    removeTestDir(base);
  });

  it('create_file refuse un lien pendant qui sort du workspace', async () => {
    const editor = new TextEditorTool();
    editor.setBaseDirectory(ws);
    const result = await editor.create('a.md', 'factice\n');
    expect(fs.existsSync(path.join(outside, 'cree-dehors.txt'))).toBe(false);
    expect(result.success).toBe(false);
  });

  it('la porte d’écriture voit un lien pendant vers .git/hooks comme un chemin protégé', () => {
    const verdict = getWorkspaceIsolation().validatePath('b.txt', 'audit-n14', 'write');
    expect(verdict.valid).toBe(false);
    expect(verdict.reason).toBe('protected_project_path');
  });

  it('apply_patch refuse un ajout à travers un lien pendant sortant', () => {
    const result = applyPatchOps(parsePatch('*** Begin Patch\n*** Add File: c.txt\n+factice\n*** End Patch'), ws);
    expect(fs.existsSync(path.join(outside, 'patch.txt'))).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
  });

  it('la porte MCP --allow-write ne confine pas un lien pendant sortant', () => {
    expect(isConfinedTarget(ws, 'd.txt')).toBe(false);
  });

  it('ne remplace pas un fichier existant derrière le lien interne', async () => {
    fs.writeFileSync(path.join(ws, 'dedans.txt'), 'original');
    const editor = new TextEditorTool();
    editor.setBaseDirectory(ws);
    const result = await editor.create('e.txt', 'remplacement');
    expect(result.success).toBe(false);
    expect(fs.readFileSync(path.join(ws, 'dedans.txt'), 'utf8')).toBe('original');
  });

  it('accepte toujours un lien pendant qui reste dans le workspace', async () => {
    const editor = new TextEditorTool();
    editor.setBaseDirectory(ws);
    const result = await editor.create('e.txt', 'factice\n');
    expect(result.success, result.error).toBe(true);
    expect(fs.readFileSync(path.join(ws, 'dedans.txt'), 'utf8')).toBe('factice\n');
  });
});
