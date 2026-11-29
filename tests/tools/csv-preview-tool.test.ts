import * as fs from 'fs/promises';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { afterEach, describe, expect, it } from 'vitest';
import { CsvPreviewTool } from '../../src/tools/csv-preview-tool.js';
import { removeTmpDirAsync, repoScratchRoot } from '../helpers/tmp.js';

// Fixtures live in the repository `tmp/`: the tool refuses every path under
// `/dev/`, so an `os.tmpdir()` on `/dev/shm` (TMPDIR used by the real sandbox
// tests) would make the parsing assertions fail for an unrelated reason.
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const roots: string[] = [];
async function fixtureRoot(): Promise<string> {
  const root = await fs.mkdtemp(path.join(repoScratchRoot(repoRoot), 'csv-preview-tool-'));
  roots.push(root);
  return root;
}
afterEach(async () => { for (const root of roots.splice(0)) await removeTmpDirAsync(root); });

describe('CsvPreviewTool', () => {
  it('parses quoted CSV and infers column types', async () => {
    const root = await fixtureRoot();
    const file = path.join(root, 'data.csv');
    await fs.writeFile(file, 'name,amount,date,note\nAlice,12.5,2026-01-02,"hello, world"\nBob,7,2026-01-03,"quoted ""value"""\n');
    const result = await new CsvPreviewTool().execute({ file, previewRows: 1 });
    expect(result.success).toBe(true);
    const data = result.data as { columns: string[]; rowCount: number; preview: Array<Record<string, string>>; inferredTypes: Record<string, string> };
    expect(data.columns).toEqual(['name', 'amount', 'date', 'note']);
    expect(data.rowCount).toBe(2);
    expect(data.preview[0]?.note).toBe('hello, world');
    expect(data.inferredTypes.amount).toBe('number');
    expect(data.inferredTypes.date).toBe('date');
  });

  it.skipIf(process.platform === 'win32')('refuses device paths before reading them', async () => {
    const result = await new CsvPreviewTool().execute({ file: '/dev/null' });
    expect(result.success).toBe(false);
    expect(result.error).toBe('Refusing unsafe file: /dev/null');
  });
});
