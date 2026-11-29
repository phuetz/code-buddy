import { initializeWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TextEditorTool } from '../../src/tools/text-editor.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';

describe('editor retries and actionable diagnostics', () => {
  let dir: string;
  let editor: TextEditorTool;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cb-idempotent-'));
    initializeWorkspaceIsolation({ directory: dir });
    ConfirmationService.getInstance().setSessionFlag('fileOperations', true);
    editor = new TextEditorTool();
    editor.setBaseDirectory(dir);
  });
  afterEach(() => { editor.dispose(); rmSync(dir, { recursive: true, force: true }); });

  it('a repeated replacement is a no-op with no write or extra undo record', async () => {
    const file = join(dir, 'calc.js');
    const old = 'return price + (price * discountPercent) / 100;';
    const next = 'return price - (price * discountPercent) / 100;';
    writeFileSync(file, old);
    expect((await editor.strReplace(file, old, next)).success).toBe(true);
    const mtime = statSync(file).mtimeMs;
    const repeat = await editor.strReplace(file, old, next);
    expect(repeat).toMatchObject({ success: true, output: expect.stringContaining('No-op: edit already applied') });
    expect(statSync(file).mtimeMs).toBe(mtime);
    expect((await editor.undoEdit()).success).toBe(true);
    expect(readFileSync(file, 'utf8')).toBe(old);
  });

  it('recognizes a unique, already-applied block with unchanged surrounding lines after restart', async () => {
    const file = join(dir, 'f.js');
    const old = 'function f() {\n  return 1;\n}';
    const next = 'function f() {\n  return 2;\n}';
    writeFileSync(file, next);
    expect(await editor.strReplace(file, old, next)).toMatchObject({ success: true, output: expect.stringContaining('No-op: edit already applied') });
  });

  it('does not mistake unrelated new text elsewhere for an applied edit', async () => {
    const file = join(dir, 'f.js');
    writeFileSync(file, 'const other = "ready";\n// missing target\n');
    expect((await editor.strReplace(file, 'completely absent original block', 'ready')).success).toBe(false);
  });

  it('reports the closest line, literal whitespace and CRLF when all matches fail', async () => {
    const file = join(dir, 'f.js');
    writeFileSync(file, 'header\r\n\treturn total * 0.8;\r\nfooter\r\n');
    const result = await editor.strReplace(file, '    return amount / factor;', 'return 0;');
    expect(result.success).toBe(false);
    expect(result.error).toContain('Closest candidate: line 2');
    expect(result.error).toContain('\\treturn total * 0.8;');
    expect(result.error).toContain('CRLF');
    expect(result.error).toMatch(/indentation/i);
  });

  it('explains successful whitespace recovery and preserves CRLF', async () => {
    const file = join(dir, 'f.js');
    writeFileSync(file, 'function f() {\r\n\treturn 1;\r\n}\r\n');
    const result = await editor.strReplace(file, 'function f() {\n    return 1;\n}', 'function f() {\n    return 2;\n}');
    expect(result.success).toBe(true);
    expect(result.output).toMatch(/flexible|whitespace/i);
    expect(result.output).toContain('CRLF');
    expect(readFileSync(file, 'utf8').replace(/\r\n/g, '')).not.toContain('\n');
  });
});
