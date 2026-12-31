import { initializeWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
/**
 * Models send multi-line old_str/new_str with LF. On a CRLF file the exact
 * match failed, the flexible strategy matched (it trims each line, `\r`
 * included) and new_str was inserted with LF: the edited lines lost their
 * `\r` and the file ended with mixed line endings (`a\r\nb\r\nc\r\n` became
 * `A\nB\nc\r\n`). A consistently CRLF file must stay CRLF.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { TextEditorTool } from '../../src/tools/text-editor.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';

describe('str_replace keeps the line endings of a CRLF file', () => {
  let dir: string;
  let editor: TextEditorTool;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-editor-crlf-'));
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
    const p = path.join(dir, 'f.cs');
    fs.writeFileSync(p, content);
    return p;
  }

  it('filters both excerpts on a failed edit without modifying the source', async () => {
    const content = 'password: fixture-source-marker\r\n';
    const p = seed(content);
    const result = await editor.strReplace(p, 'demo://fixture:marker' + 'a'.repeat(350) + '@host', 'new');
    expect(result.success).toBe(false);
    expect(result.error).toContain('Closest candidate');
    expect(result.error).not.toContain('marker');
    expect(fs.readFileSync(p, 'utf8')).toBe(content);
  });

  it('writes a multi-line LF replacement with CRLF', async () => {
    const p = seed('a\r\nb\r\nc\r\n');
    const r = await editor.strReplace(p, 'a\nb', 'A\nB\nB2');
    expect(r.success).toBe(true);
    expect(fs.readFileSync(p, 'utf-8')).toBe('A\r\nB\r\nB2\r\nc\r\n');
  });

  it('still edits a single line of a CRLF file', async () => {
    const p = seed('a\r\nb\r\nc\r\n');
    await editor.strReplace(p, 'b', 'B');
    expect(fs.readFileSync(p, 'utf-8')).toBe('a\r\nB\r\nc\r\n');
  });

  it('leaves LF files as LF', async () => {
    const p = seed('a\nb\nc\n');
    await editor.strReplace(p, 'a\nb', 'A\nB');
    expect(fs.readFileSync(p, 'utf-8')).toBe('A\nB\nc\n');
  });
});
