import { initializeWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
/**
 * First coding task on a small local model (relecture « première heure », 16/10/2026):
 *
 * 1. `str_replace` with an EMPTY `old_str` matched index 0, so the "replacement"
 *    was silently prepended to a non-empty file. A 4B model did exactly that on
 *    `liste.mjs` and the program stopped parsing.
 * 2. An edit that leaves a `.js`/`.mjs`/`.cjs` file unparsable reported plain
 *    success, so the model only discovered the breakage minutes later (or never).
 *    The tool now runs `node --check` on the written file and appends the error.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TextEditorTool } from '../../src/tools/text-editor.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';

describe('text editor guards for a first coding task', () => {
  let dir: string;
  let editor: TextEditorTool;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-editor-first-task-'));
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

  function seed(name: string, content: string): string {
    const p = path.join(dir, name);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
    return p;
  }

  describe('empty old_str', () => {
    it('refuses to prepend into a non-empty file and leaves it untouched', async () => {
      const original = "export const a = 1;\nconsole.log(a);\n";
      const p = seed('liste.mjs', original);

      const r = await editor.strReplace(p, '', 'let x = ;\n');

      expect(r.success).toBe(false);
      expect(r.error).toMatch(/old_str is empty/i);
      expect(r.error).toMatch(/view_file/);
      expect(fs.readFileSync(p, 'utf-8')).toBe(original);
    });

    it('still fills an empty file', async () => {
      const p = seed('vide.mjs', '');

      const r = await editor.strReplace(p, '', 'export const b = 2;\n');

      expect(r.success).toBe(true);
      expect(fs.readFileSync(p, 'utf-8')).toBe('export const b = 2;\n');
    });
  });

  describe('syntax check after writing JavaScript', () => {
    it('appends the node --check error when str_replace breaks an .mjs file', async () => {
      const p = seed('liste.mjs', "export function f() {\n  return 1;\n}\n");

      const r = await editor.strReplace(p, '  return 1;', '  try: return 1; catch {}');

      expect(r.success).toBe(true);
      expect(r.output).toMatch(/Syntax check failed/);
      expect(r.output).toMatch(/SyntaxError/);
      expect(r.output).toMatch(/liste\.mjs/);
    });

    it('stays silent when the edited file still parses', async () => {
      const p = seed('liste.mjs', "export function f() {\n  return 1;\n}\n");

      const r = await editor.strReplace(p, '  return 1;', '  return 2;');

      expect(r.success).toBe(true);
      expect(r.output ?? '').not.toMatch(/Syntax check failed/);
    });

    it('checks a created test file too', async () => {
      const p = path.join(dir, 'test', 'liste.test.mjs');

      const r = await editor.create(p, "import test from 'node:test';\ntest('x', () => {\n  const = 3;\n});\n");

      expect(r.success).toBe(true);
      expect(r.output).toMatch(/Syntax check failed/);
      expect(fs.existsSync(p)).toBe(true);
    });

    it('does not check files that are not JavaScript', async () => {
      const p = seed('notes.md', '# notes\n');

      const r = await editor.strReplace(p, '# notes', '# notes ) ( {');

      expect(r.success).toBe(true);
      expect(r.output ?? '').not.toMatch(/Syntax check failed/);
    });
  });
});
