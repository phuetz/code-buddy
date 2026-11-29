/**
 * Banc Hermes 20/10, lot 5 (v18-05-buddy-1 et -3) : view_file affichait
 * « Contents of /data/…/project/service/config.py: » et le modèle a recopié ce
 * chemin absolu dans answer.json, où un chemin relatif au projet était attendu.
 * L'en-tête donne le chemin relatif quand le fichier est dans le projet.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TextEditorTool } from '../../src/tools/text-editor.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';

describe('view_file names workspace files relative to the project', () => {
  let dir: string;
  let editor: TextEditorTool;

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cb-editor-rel-')));
    (ConfirmationService as unknown as { instance?: ConfirmationService }).instance = undefined;
    editor = new TextEditorTool();
    editor.setBaseDirectory(dir);
    fs.mkdirSync(path.join(dir, 'service'));
    fs.writeFileSync(path.join(dir, 'service', 'config.py'), 'PORT = 8080\n');
  });

  afterEach(() => {
    editor.dispose();
    (ConfirmationService as unknown as { instance?: ConfirmationService }).instance = undefined;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('uses the relative path for an absolute request inside the project', async () => {
    const r = await editor.view(path.join(dir, 'service', 'config.py'));
    expect(r.output).toBe(`Contents of ${path.join('service', 'config.py')}:\n1: PORT = 8080\n2: `);
    expect(r.output).not.toContain(dir);
  });

  it('uses the relative path for a line range too', async () => {
    const r = await editor.view(path.join(dir, 'service', 'config.py'), [1, 1]);
    expect(r.output).toBe(`Lines 1-1 of ${path.join('service', 'config.py')}:\n1: PORT = 8080`);
  });
});
