/**
 * A hunk with only '+' lines (no context, no removal) was spliced at the
 * running line index, i.e. at the TOP of the file for the first hunk: a
 * function appended to a Go file landed before `package main` and broke the
 * build, with success. In the Codex format a pure addition is appended at
 * the end of the file.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ApplyPatchTool, computePatchedFiles, parsePatch } from '../../src/tools/apply-patch.js';

function patchFor(...added: string[]): string {
  return ['*** Begin Patch', '*** Update File: main.go', '@@', ...added.map((l) => `+${l}`), '*** End Patch'].join('\n');
}

describe('apply_patch appends pure-addition hunks at the end of the file', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-apply-patch-append-'));
    file = path.join(dir, 'main.go');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('appends after the last line and keeps the final newline', async () => {
    fs.writeFileSync(file, 'package main\n\nfunc a() {}\n');
    const result = await new ApplyPatchTool().execute({ patch: patchFor('func b() {}') }, dir);
    expect(result.success).toBe(true);
    expect(fs.readFileSync(file, 'utf-8')).toBe('package main\n\nfunc a() {}\nfunc b() {}\n');
  });

  it('appends to a file without a final newline', async () => {
    fs.writeFileSync(file, 'package main');
    await new ApplyPatchTool().execute({ patch: patchFor('func b() {}') }, dir);
    expect(fs.readFileSync(file, 'utf-8')).toBe('package main\nfunc b() {}');
  });

  it('still locates a later hunk that edits text above the appended lines', async () => {
    fs.writeFileSync(file, 'package main\n\nfunc a() {}\n');
    const patch = [
      '*** Begin Patch',
      '*** Update File: main.go',
      '@@',
      '+func b() {}',
      '@@',
      '-func a() {}',
      '+func a() { b() }',
      '*** End Patch',
    ].join('\n');
    const result = await new ApplyPatchTool().execute({ patch }, dir);
    expect(result.success).toBe(true);
    expect(fs.readFileSync(file, 'utf-8')).toBe('package main\n\nfunc a() { b() }\nfunc b() {}\n');
  });

  it('gives the review gate the same content', () => {
    fs.writeFileSync(file, 'package main\n\nfunc a() {}\n');
    const { changes, errors } = computePatchedFiles(parsePatch(patchFor('func b() {}')), dir);
    expect(errors).toEqual([]);
    expect(changes[0]?.newContent).toBe('package main\n\nfunc a() {}\nfunc b() {}\n');
  });
});
