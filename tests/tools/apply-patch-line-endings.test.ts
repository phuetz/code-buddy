/**
 * apply_patch split files on '\n' and rejoined them with '\n'. On a CRLF
 * file every patched line came from the (LF) patch, so the hunk region lost
 * its '\r' (here the whole file: `x = 1\r\ny = 2\r\nz = 3\r\n` became
 * `x = 1\ny = 20\nz = 3\n`). The reverse also corrupted: a patch pasted with
 * CRLF added '\r' to the lines it inserted into an LF file.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ApplyPatchTool, computePatchedFiles, parsePatch } from '../../src/tools/apply-patch.js';

const PATCH_LINES = ['*** Begin Patch', '*** Update File: a.cs', '@@', ' x = 1', '-y = 2', '+y = 20', ' z = 3', '*** End Patch'];

describe('apply_patch preserves the line endings of the file', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-apply-patch-eol-'));
    file = path.join(dir, 'a.cs');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('keeps a CRLF file CRLF when the patch uses LF', async () => {
    fs.writeFileSync(file, 'x = 1\r\ny = 2\r\nz = 3\r\n');
    const result = await new ApplyPatchTool().execute({ patch: PATCH_LINES.join('\n') }, dir);
    expect(result.success).toBe(true);
    expect(fs.readFileSync(file, 'utf-8')).toBe('x = 1\r\ny = 20\r\nz = 3\r\n');
  });

  it('keeps an LF file LF when the patch was pasted with CRLF', async () => {
    fs.writeFileSync(file, 'x = 1\ny = 2\nz = 3\n');
    const result = await new ApplyPatchTool().execute({ patch: PATCH_LINES.join('\r\n') }, dir);
    expect(result.success).toBe(true);
    expect(fs.readFileSync(file, 'utf-8')).toBe('x = 1\ny = 20\nz = 3\n');
  });

  it('gives the review gate the same CRLF content', () => {
    fs.writeFileSync(file, 'x = 1\r\ny = 2\r\nz = 3\r\n');
    const { changes, errors } = computePatchedFiles(parsePatch(PATCH_LINES.join('\n')), dir);
    expect(errors).toEqual([]);
    expect(changes[0]?.newContent).toBe('x = 1\r\ny = 20\r\nz = 3\r\n');
  });
});
