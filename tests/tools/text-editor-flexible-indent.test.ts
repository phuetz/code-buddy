import { initializeWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
/**
 * The flexible strategy matches old_str line by line after trimming, so it
 * accepts an old_str written without the block's indentation — but new_str
 * was then written with the model's (missing) indentation: in Python the
 * replaced lines landed at column 0 and broke the function (`def f():\n
 * x = 10\n...`), with success. The replacement must be re-based on the
 * indentation the match found in the file.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TextEditorTool } from '../../src/tools/text-editor.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';

describe('flexible match keeps the indentation of the matched block', () => {
  let dir: string;
  let editor: TextEditorTool;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-editor-indent-'));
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

  async function edit(content: string, oldStr: string, newStr: string): Promise<string> {
    const p = path.join(dir, 'f.py');
    fs.writeFileSync(p, content);
    const r = await editor.strReplace(p, oldStr, newStr);
    expect(r.success).toBe(true);
    return fs.readFileSync(p, 'utf-8');
  }

  it('re-indents an unindented replacement into a Python function', async () => {
    expect(await edit('def f():\n    x = 1\n    y = 2\n    return x\n', 'x = 1\ny = 2', 'x = 10\ny = 20'))
      .toBe('def f():\n    x = 10\n    y = 20\n    return x\n');
  });

  it('keeps the relative indentation of nested lines', async () => {
    expect(await edit('class A:\n    def m(self):\n        if a:\n            b()\n', 'if a:\n    b()', 'if a:\n    c()\n    d()'))
      .toBe('class A:\n    def m(self):\n        if a:\n            c()\n            d()\n');
  });

  it('does not double-indent a replacement that is already indented', async () => {
    expect(await edit('def f():\n    x = 1\n    y = 2\n', 'x = 1\ny = 2', '    x = 10\n    y = 20'))
      .toBe('def f():\n    x = 10\n    y = 20\n');
  });

  it('leaves exact matches untouched', async () => {
    expect(await edit('def f():\n    x = 1\n', '    x = 1', '    x = 2')).toBe('def f():\n    x = 2\n');
  });
});
