import { initializeWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TextEditorTool } from '../../src/tools/text-editor.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';

describe('TextEditorTool.undoEdit : annulation fidèle', () => {
  let dir: string;
  let editor: TextEditorTool;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cb-undo-'));
    initializeWorkspaceIsolation({ directory: dir });
    ConfirmationService.getInstance().setSessionFlag('fileOperations', true);
    editor = new TextEditorTool();
    editor.setBaseDirectory(dir);
  });
  afterEach(() => { vi.unstubAllEnvs(); editor.dispose(); rmSync(dir, { recursive: true, force: true }); });

  it('ne restaure que l\'occurrence remplacée quand le texte inséré existait déjà ailleurs', async () => {
    const file = join(dir, 'a.txt');
    writeFileSync(file, 'foo bar\nbar bar');
    // remplace UNE occurrence unique de "foo" par "bar" : « bar » existe déjà deux fois
    expect((await editor.strReplace(file, 'foo', 'bar')).success).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('bar bar\nbar bar');
    expect((await editor.undoEdit()).success).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('foo bar\nbar bar');
  });

  it('annule une insertion de plusieurs lignes en entier', async () => {
    const file = join(dir, 'b.txt');
    writeFileSync(file, 'l1\nl2');
    expect((await editor.insert(file, 2, 'x\ny\nz')).success).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('l1\nx\ny\nz\nl2');
    expect((await editor.undoEdit()).success).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('l1\nl2');
  });

  it('annule une insertion à la ligne 1', async () => {
    const file = join(dir, 'c.txt');
    writeFileSync(file, 'l1\nl2');
    expect((await editor.insert(file, 1, 'top')).success).toBe(true);
    expect((await editor.undoEdit()).success).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('l1\nl2');
  });

  it('garde l\'entrée d\'historique quand l\'annulation est refusée (fichier modifié ailleurs)', async () => {
    const file = join(dir, 'd.txt');
    writeFileSync(file, 'one two');
    await editor.strReplace(file, 'one', 'uno');
    writeFileSync(file, 'modifié ailleurs');
    const refused = await editor.undoEdit();
    expect(refused.success).toBe(false);
    expect(editor.getEditHistory()).toHaveLength(1);
    // l'utilisateur remet l'état attendu : l'annulation doit alors réussir
    writeFileSync(file, 'uno two');
    expect((await editor.undoEdit()).success).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('one two');
    expect(editor.getEditHistory()).toHaveLength(0);
  });

  it('annule un replaceLines en rendant le contenu d\'origine', async () => {
    const file = join(dir, 'e.txt');
    writeFileSync(file, 'a\nb\nc\nd');
    const r = await editor.replaceLines(file, 2, 3, 'B\nC');
    expect(r.success).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('a\nB\nC\nd');
    expect((await editor.undoEdit()).success).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('a\nb\nc\nd');
  });

  it('annule une édition faite par chemin relatif avec un répertoire de base distinct du cwd', async () => {
    const sub = join(dir, 'sub');
    mkdirSync(sub);
    writeFileSync(join(sub, 'file.txt'), 'alpha beta');
    editor.setBaseDirectory(sub);
    expect((await editor.strReplace('file.txt', 'alpha', 'ALPHA')).success).toBe(true);
    expect(readFileSync(join(sub, 'file.txt'), 'utf8')).toBe('ALPHA beta');
    const undo = await editor.undoEdit();
    expect(undo.success).toBe(true);
    expect(readFileSync(join(sub, 'file.txt'), 'utf8')).toBe('alpha beta');
  });

  it('annule un create fait par chemin relatif avec un répertoire de base distinct du cwd', async () => {
    const sub = join(dir, 'sub2');
    mkdirSync(sub);
    editor.setBaseDirectory(sub);
    expect((await editor.create('new.txt', 'x')).success).toBe(true);
    expect(existsSync(join(sub, 'new.txt'))).toBe(true);
    expect((await editor.undoEdit()).success).toBe(true);
    expect(existsSync(join(sub, 'new.txt'))).toBe(false);
  });

  it.each(['version 1', ''])('restaure la version précédente (%j) avant d’annuler la création initiale', async (initial) => {
    const file = join(dir, 'recreated.txt');
    expect((await editor.create('recreated.txt', initial)).success).toBe(true);
    expect((await editor.create('recreated.txt', 'version 2')).success).toBe(true);
    expect((await editor.undoEdit()).success).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(initial);
    expect(editor.getEditHistory()).toHaveLength(1);
    expect((await editor.undoEdit()).success).toBe(true);
    expect(existsSync(file)).toBe(false);
    expect(editor.getEditHistory()).toHaveLength(0);
  });

  it.each([false, true])('préserve le travail extérieur et permet de réessayer après create (remplacement : %s)', async (replace) => {
    const file = join(dir, 'external.txt');
    expect((await editor.create('external.txt', 'version 1')).success).toBe(true);
    if (replace) expect((await editor.create('external.txt', 'version 2')).success).toBe(true);
    const history = editor.getEditHistory();
    writeFileSync(file, 'travail utilisateur');
    const refused = await editor.undoEdit();
    expect(refused.success).toBe(false);
    expect(refused.error).toContain('modified externally');
    expect(readFileSync(file, 'utf8')).toBe('travail utilisateur');
    expect(editor.getEditHistory()).toEqual(history);
    writeFileSync(file, replace ? 'version 2' : 'version 1');
    expect((await editor.undoEdit()).success).toBe(true);
    if (replace) {
      expect(readFileSync(file, 'utf8')).toBe('version 1');
      expect((await editor.undoEdit()).success).toBe(true);
    }
    expect(existsSync(file)).toBe(false);
    expect(editor.getEditHistory()).toHaveLength(0);
  });

  it('conserve l’historique si le fichier créé a disparu', async () => {
    const file = join(dir, 'missing.txt');
    expect((await editor.create('missing.txt', 'contenu')).success).toBe(true);
    rmSync(file);
    expect((await editor.undoEdit()).success).toBe(false);
    expect(editor.getEditHistory()).toHaveLength(1);
    writeFileSync(file, 'contenu');
    expect((await editor.undoEdit()).success).toBe(true);
    expect(editor.getEditHistory()).toHaveLength(0);
  });

  it('permet une nouvelle recréation après annulation sans accepter un contenu extérieur', async () => {
    const file = join(dir, 'again.txt');
    expect((await editor.create('again.txt', 'version 1')).success).toBe(true);
    expect((await editor.create('again.txt', 'version 2')).success).toBe(true);
    expect((await editor.undoEdit()).success).toBe(true);
    expect((await editor.create('again.txt', 'version 3')).success).toBe(true);
    expect((await editor.undoEdit()).success).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('version 1');
    writeFileSync(file, 'travail utilisateur');
    expect((await editor.create('again.txt', 'version 4')).success).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe('travail utilisateur');
  });

  it('restaure aussi une recréation approuvée par la revue statique', async () => {
    vi.stubEnv('CODEBUDDY_DIFF_REVIEW', 'static');
    const file = join(dir, 'reviewed.txt');
    expect((await editor.create('reviewed.txt', 'version 1')).success).toBe(true);
    expect((await editor.create('reviewed.txt', 'version 2')).success).toBe(true);
    writeFileSync(file, 'travail utilisateur');
    expect((await editor.undoEdit()).success).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe('travail utilisateur');
    expect(editor.getEditHistory()).toHaveLength(2);
    writeFileSync(file, 'version 2');
    expect((await editor.undoEdit()).success).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe('version 1');
    expect((await editor.undoEdit()).success).toBe(true);
    expect(existsSync(file)).toBe(false);
  });

  it('ne s’approprie pas le contenu extérieur restauré par l’annulation d’une édition', async () => {
    const file = join(dir, 'ownership.txt');
    expect((await editor.create('ownership.txt', 'contenu initial')).success).toBe(true);
    writeFileSync(file, 'travail utilisateur');
    expect((await editor.strReplace('ownership.txt', 'utilisateur', 'UTILISATEUR')).success).toBe(true);
    expect((await editor.undoEdit()).success).toBe(true);
    expect((await editor.create('ownership.txt', 'remplacement')).success).toBe(false);
    expect(readFileSync(file, 'utf8')).toBe('travail utilisateur');
  });
});
