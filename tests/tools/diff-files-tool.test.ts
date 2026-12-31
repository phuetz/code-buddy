import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { describe, expect, it } from 'vitest';
import { DiffFilesTool } from '../../src/tools/diff-files-tool.js';
describe('DiffFilesTool', () => { it('creates a unified diff for files under root', async () => { const root = await fs.mkdtemp(path.join(os.tmpdir(), 'diff-files-tool-')); await fs.writeFile(path.join(root, 'a.txt'), 'one\ntwo\nthree'); await fs.writeFile(path.join(root, 'b.txt'), 'one\nTWO\nthree\nfour'); const result = await new DiffFilesTool().execute({ root, left: 'a.txt', right: 'b.txt' }); expect(result.success).toBe(true); expect(result.output).toContain('-two'); expect(result.output).toContain('+TWO'); expect(result.output).toContain('+four'); }); });

it('shows removed lines before added lines for consecutive replacements', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'diff-replace-'));
  try {
    await fs.writeFile(path.join(root, 'a'), 'start\nold\nolder\nend');
    await fs.writeFile(path.join(root, 'b'), 'start\nnew\nnewer\nend');
    const result = await new DiffFilesTool().execute({ root, left: 'a', right: 'b' });
    expect(result.output).toBe('--- a\n+++ b\n start\n-old\n-older\n+new\n+newer\n end');
    expect(result.data).toMatchObject({
      root, left: 'a', right: 'b', changed: 4,
      diff: '--- a\n+++ b\n start\n+new\n+newer\n-old\n-older\n end',
    });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
