/**
 * On the default (ungated) path, a hunk that could not be located was only
 * recorded: the file was still written with the OTHER hunks applied, listed
 * as "Updated", and the tool returned success because the output had more
 * than one line. The agent believed the change was made while the file held
 * half of it. An update whose hunks do not all resolve must leave the file
 * untouched (as in Codex), and any failure must fail the tool call.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ApplyPatchTool } from '../../src/tools/apply-patch.js';

describe('apply_patch does not half-apply an update and report success', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-apply-patch-partial-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('leaves the file untouched when one of its hunks fails', async () => {
    const file = path.join(dir, 'a.py');
    fs.writeFileSync(file, 'x = 1\ny = 2\n');
    const patch = [
      '*** Begin Patch',
      '*** Update File: a.py',
      '@@',
      '-x = 1',
      '+x = 10',
      '@@',
      '-zzz = 3',
      '+zzz = 30',
      '*** End Patch',
    ].join('\n');

    const result = await new ApplyPatchTool().execute({ patch }, dir);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(/Hunk failed in a\.py/);
    expect(fs.readFileSync(file, 'utf-8')).toBe('x = 1\ny = 2\n');
  });

  it('fails the call and leaves all files unchanged when any hunk fails', async () => {
    fs.writeFileSync(path.join(dir, 'a.py'), 'a = 1\n');
    fs.writeFileSync(path.join(dir, 'b.py'), 'b = 1\n');
    const patch = [
      '*** Begin Patch',
      '*** Update File: a.py',
      '@@',
      '-a = 1',
      '+a = 2',
      '*** Update File: b.py',
      '@@',
      '-missing = 1',
      '+missing = 2',
      '*** End Patch',
    ].join('\n');

    const result = await new ApplyPatchTool().execute({ patch }, dir);

    expect(result.success).toBe(false);
    expect(result.error).not.toMatch(/Updated: a\.py/);
    expect(result.error).toMatch(/Hunk failed in b\.py/);
    expect(fs.readFileSync(path.join(dir, 'a.py'), 'utf-8')).toBe('a = 1\n');
    expect(fs.readFileSync(path.join(dir, 'b.py'), 'utf-8')).toBe('b = 1\n');
  });
});
