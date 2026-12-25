import * as fs from 'fs/promises';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { afterEach, describe, expect, it } from 'vitest';
import { JsonQueryTool } from '../../src/tools/json-query-tool.js';
import { createAuthoredExtraTools } from '../../src/tools/registry/authored-extra-tools.js';
import { removeTmpDirAsync, repoScratchRoot } from '../helpers/tmp.js';

// Fixtures live in the repository `tmp/`: the tool refuses every path under
// `/dev/`, so an `os.tmpdir()` on `/dev/shm` (TMPDIR used by the real sandbox
// tests) would make the query assertions fail for an unrelated reason.
const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const roots: string[] = [];
async function fixtureRoot(prefix: string): Promise<string> {
  const root = await fs.mkdtemp(path.join(repoScratchRoot(repoRoot), prefix));
  roots.push(root);
  return root;
}
afterEach(async () => { for (const root of roots.splice(0)) await removeTmpDirAsync(root); });

describe('JsonQueryTool', () => {
  it('resolves registered calls in their workspace and refuses resolved escapes', async () => {
    const root = await fixtureRoot('json-query-scope-');
    const workspace = path.join(root, 'workspace');
    const elsewhere = path.join(root, 'elsewhere');
    await fs.mkdir(workspace);
    await fs.mkdir(elsewhere);
    await fs.writeFile(path.join(workspace, 'data.json'), '{"amount":20}');
    await fs.writeFile(path.join(elsewhere, 'data.json'), '{"amount":99}');
    await fs.symlink(elsewhere, path.join(workspace, 'linked'), 'junction');

    const tool = createAuthoredExtraTools().find(candidate => candidate.name === 'json_query')!;
    const context = { cwd: workspace };
    expect(await tool.execute({ file: 'data.json', path: 'amount' }, context)).toMatchObject({ success: true, output: '20' });
    for (const file of [path.join('..', 'elsewhere', 'data.json'), path.join(elsewhere, 'data.json'), path.join('linked', 'data.json')]) {
      expect(await tool.execute({ file, path: 'amount' }, context)).toMatchObject({
        success: false,
        error: 'File access refused: path must be within the workspace',
      });
    }
  });

  it('accepts bracket indices as well as dotted indices', async () => {
    const root = await fixtureRoot('json-query-brackets-');
    const file = path.join(root, 'data.json');
    await fs.writeFile(file, '{"items":[{"amount":10},{"amount":20}]}');
    for (const queryPath of ['items[1].amount', 'items.1.amount']) {
      const result = await new JsonQueryTool().execute({ file, path: queryPath });
      expect(result.success).toBe(true);
      expect((result.data as { value: number }).value).toBe(20);
    }
    expect((await new JsonQueryTool().execute({ file, path: 'items[1' })).success).toBe(false);
  });
  it('queries simple dotted paths and array indices', async () => {
    const root = await fixtureRoot('json-query-tool-');
    const file = path.join(root, 'data.json');
    await fs.writeFile(file, JSON.stringify({ app: { items: [{ name: 'first' }] } }));
    const result = await new JsonQueryTool().execute({ file, path: 'app.items.0.name' });
    expect(result.success).toBe(true);
    expect((result.data as { value: string }).value).toBe('first');
  });

  it('returns a clean error for invalid paths', async () => {
    const root = await fixtureRoot('json-query-tool-');
    const file = path.join(root, 'data.json');
    await fs.writeFile(file, JSON.stringify({ app: {} }));
    const result = await new JsonQueryTool().execute({ file, path: 'app.missing.name' });
    expect(result.success).toBe(false);
    expect(result.error).toContain('Path segment not found');
  });

  it.skipIf(process.platform === 'win32')('refuses device paths before reading them', async () => {
    const result = await new JsonQueryTool().execute({ file: '/dev/null', path: 'a' });
    expect(result.success).toBe(false);
    expect(result.error).toBe('Refusing unsafe file: /dev/null');
  });
});
