import { initializeWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
/**
 * Banc Hermes 20/10, v18-12-buddy-1 et -3 : le modèle avait proposé la bonne
 * réponse, mais create_file refusait d'écraser un fichier qu'il venait
 * lui-même d'écrire et renvoyait vers str_replace_editor, absent du plafond.
 * Un fichier écrit par cet outil dans la session, inchangé depuis, peut être
 * remplacé ; un fichier de l'utilisateur, jamais.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TextEditorTool } from '../../src/tools/text-editor.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';

describe('create_file replaces only what it wrote itself', () => {
  let dir: string;
  let editor: TextEditorTool;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-editor-self-'));
    initializeWorkspaceIsolation({ directory: dir });
    (ConfirmationService as unknown as { instance?: ConfirmationService }).instance = undefined;
    ConfirmationService.getInstance().setSessionFlag('fileOperations', true);
    editor = new TextEditorTool();
    editor.setBaseDirectory(dir);
  });

  afterEach(() => {
    editor.dispose();
    (ConfirmationService as unknown as { instance?: ConfirmationService }).instance = undefined;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('replaces its own unchanged output', async () => {
    const p = path.join(dir, 'out.json');
    expect((await editor.create(p, '{"values":[1]}\n')).success).toBe(true);
    const second = await editor.create(p, '{"values":[-1,-2,2]}\n');
    expect(second.success).toBe(true);
    expect(fs.readFileSync(p, 'utf-8')).toBe('{"values":[-1,-2,2]}\n');
  });

  it('refuses a file that already existed, without naming an absent tool as the only way', async () => {
    const p = path.join(dir, 'user.json');
    fs.writeFileSync(p, 'user data\n');
    const r = await editor.create(p, 'x\n');
    expect(r.success).toBe(false);
    expect(fs.readFileSync(p, 'utf-8')).toBe('user data\n');
    expect(r.error).toContain('File already exists');
  });

  it('refuses when its own file was changed since', async () => {
    const p = path.join(dir, 'out.json');
    await editor.create(p, 'first\n');
    fs.writeFileSync(p, 'changed by someone else\n');
    const r = await editor.create(p, 'second\n');
    expect(r.success).toBe(false);
    expect(fs.readFileSync(p, 'utf-8')).toBe('changed by someone else\n');
  });
});
