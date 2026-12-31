import { explainEditMismatch } from '../../src/utils/edit-diagnostics.js';
import { initializeWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TextEditorTool } from '../../src/tools/text-editor.js';
import { MultiEditTool } from '../../src/tools/multi-edit.js';
import { UnifiedDiffEditor } from '../../src/tools/unified-diff-editor.js';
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

  it('protects ranged reads, failed matches and recovered diffs while editing the original bytes', async () => {
    const file = join(dir, 'block.md');
    const lines = ['before', '-----BEGIN ' + 'PRIVATE KEY-----', 'needle fixture-marker', 'needle second-marker',
      '-----END ' + 'PRIVATE KEY-----', 'public after'];
    writeFileSync(file, lines.join('\r\n'));
    const read = await editor.view(file, [3, 3]);
    expect(read.output).toContain('3: [REDACTED:private_key]');
    const failed = await editor.strReplace(file, 'needle fixture-marker with completely different words', 'new');
    expect(failed.error).toContain('String not found in file: "[REDACTED:private_key]"');
    expect(failed.error).toContain('Closest candidate: line 3');
    const recovered = await editor.strReplace(file, 'needle   second-marker', 'needle changed-marker');
    expect(recovered.output).toContain('Match recovered');
    expect(recovered.output).toContain('1 addition and 1 removal');
    expect(JSON.stringify([read, failed, recovered])).not.toContain('marker');
    lines[3] = 'needle changed-marker';
    expect(readFileSync(file, 'utf8')).toBe(lines.join('\r\n'));
  });

  it('uses the actual recovered position for a private single token', async () => {
    const file = join(dir, 'single.md');
    const word = 'fixturemarker'.repeat(4);
    writeFileSync(file, ['before', '-----BEGIN ' + 'PRIVATE KEY-----', word, '-----END ' + 'PRIVATE KEY-----'].join('\r\n'));
    const failed = await editor.strReplace(file, word.slice(0, 30) + 'unrelated', 'x');
    expect(failed.error).not.toContain('fixturemarker');
    expect.soft(failed.error).toContain('Closest candidate: line 3');
    // Same trigram set, but too short for the actual matcher.
    writeFileSync(file, ['-----BEGIN ' + 'PRIVATE KEY-----', word.slice(0, 25), word, '-----END ' + 'PRIVATE KEY-----'].join('\r\n'));
    const result = await editor.strReplace(file, word.slice(0, -1) + 'x', 'fixture-new');
    expect(result.success, result.error).toBe(true);
    expect.soft(result.output).toContain('Closest candidate: line 3');
    expect(result.output).not.toContain('fixturemarker');
    expect(readFileSync(file, 'utf8').split('\r\n')[2]).toBe('fixture-new');
  });

  it('reports the LCS fallback position before rendering the private context', async () => {
    const file = join(dir, 'fallback.md');
    const word = 'fixturemarker'.repeat(4);
    writeFileSync(file, ['-----BEGIN ' + 'PRIVATE KEY-----', word.slice(0, 25), word, '-----END ' + 'PRIVATE KEY-----'].join('\r\n'));
    const result = await editor.strReplace(file, word.slice(4) + word.slice(0, 4), 'fixture-new');
    expect(result.output).toContain('Match recovered using LCS');
    expect(result.output).toContain('Closest candidate: line 3');
    expect(result.output).not.toContain('fixturemarker');
    expect(readFileSync(file, 'utf8').split('\r\n')[2]).toBe('fixture-new');
  });

  it('protects failed requests even when public words win the diagnostic score', async () => {
    const file = join(dir, 'tail.md');
    writeFileSync(file, ['fixture-marker', 'fixture-marker', '-----END ' + 'PRIVATE KEY-----', 'ordinary public words'].join('\n'));
    const multi = new MultiEditTool();
    multi.setBaseDirectory(dir);
    const missing = 'ordinary public words fixture-marker';
    const diff = await new UnifiedDiffEditor({ enableBackups: false }).applyDiff({
      filePath: file, hunks: [{ searchText: missing, replaceText: 'x' }],
    });
    expect(diff.hunksFailed).toBe(1);
    const errors = [
      (await multi.execute(file, [{ old_string: 'fixture-marker', new_string: 'x' }])).error,
      (await multi.execute(file, [{ old_string: missing, new_string: 'x' }])).error,
      (await editor.strReplace(file, missing, 'x')).error, diff.errors[0],
    ];
    for (const error of errors) {
      expect.soft(error).toContain('[REDACTED:private_key]');
      expect.soft(error).not.toContain('marker');
    }
  });

  it('keeps PEM state when the opening line falls between the head and tail', async () => {
    const file = join(dir, 'long.md');
    writeFileSync(file, 'text\n'.repeat(410) + '-----BEGIN ' + 'PRIVATE KEY-----\n' + 'fixture-marker\n'.repeat(120));
    const result = await editor.view(file);
    expect(result.output).toContain('lines omitted');
    expect(result.output).toContain('[REDACTED:private_key]');
    expect(result.output).not.toContain('marker');
  });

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

it('ignores indentation, short subsets and empty lines when ranking candidates', () => {
  for (const other of ['    ', 'cal']) {
    expect.soft(explainEditMismatch(other + '\n    calcDiscounts();', '    calcDiscount();')).toContain('Closest candidate: line 2');
  }
  expect.soft(explainEditMismatch('\n    \nactual', '\nactual', 0)).toContain('Closest candidate: line 3');
  expect.soft(explainEditMismatch('before\r\nactual', '\r\nactual', 6)).toContain('Closest candidate: line 2');
  expect.soft(explainEditMismatch(' \n\t', 'actual')).not.toContain('Closest candidate: line');
});
