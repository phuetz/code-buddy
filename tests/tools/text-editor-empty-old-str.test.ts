import { initializeWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
/**
 * An empty old_str matched "everywhere": the exact strategy accepted it
 * (`content.includes('')` is always true), so str_replace silently prepended
 * new_str to the file, and with replace_all it inserted new_str between EVERY
 * character (`content.split('').join(newStr)`). Both reported success. An
 * empty old_str identifies no location: the edit must be refused untouched.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TextEditorTool } from '../../src/tools/text-editor.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';

describe('str_replace refuses an empty old_str', () => {
  let dir: string;
  let editor: TextEditorTool;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-editor-empty-old-'));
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

  function seed(content: string): string {
    const p = path.join(dir, 'f.ts');
    fs.writeFileSync(p, content);
    return p;
  }

  it('does not prepend new_str to the file', async () => {
    const p = seed('abc\n');
    const r = await editor.strReplace(p, '', 'X');
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/old_str/);
    expect(fs.readFileSync(p, 'utf-8')).toBe('abc\n');
  });

  it('does not interleave new_str between every character with replace_all', async () => {
    const p = seed('abc\n');
    const r = await editor.strReplace(p, '', 'X', true);
    expect(r.success).toBe(false);
    expect(fs.readFileSync(p, 'utf-8')).toBe('abc\n');
  });
});
