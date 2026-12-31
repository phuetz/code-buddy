import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createAuthoredExtraTools } from '../../src/tools/registry/authored-extra-tools.js';
import { makeTmpDir, removeTmpDirAsync, repoScratchRoot } from '../helpers/tmp.js';

const tools = createAuthoredExtraTools();
const fake = 'ghp_' + 'Z'.repeat(36);
let cwd: string;

function run(name: string, args: Record<string, unknown> = {}) {
  return tools.find(tool => tool.name === name)!.execute({ root: '.', ...args }, { cwd });
}

describe('project tool observations', () => {
  // The CSV reader deliberately refuses /dev, including /dev/shm temporary directories.
  beforeEach(() => { cwd = makeTmpDir('project-results-', repoScratchRoot(process.cwd())); });
  afterEach(async () => { await removeTmpDirAsync(cwd); });

  it('resolves both relative roots in the session and filters both output channels', async () => {
    await writeFile(join(cwd, 'package.json'), JSON.stringify({
      dependencies: { oak: '^1' }, devDependencies: { ash: '~2' },
      scripts: { check: 'vitest', ship: 'echo ' + fake }, engines: { node: '>=22' },
    }));
    await writeFile(join(cwd, 'yarn.lock'), '');
    await writeFile(join(cwd, 'work.ts'), '\n// TODO: ship later ' + fake);
    const deps = await run('dep_inspect');
    const todos = await run('todo_scan');
    expect(deps.data).toMatchObject({ root: cwd, scripts: { ship: expect.stringContaining('echo [REDACTED') } });
    expect(todos.data).toMatchObject({ root: cwd, total: 1, byType: { TODO: [{ text: expect.stringContaining('ship later [REDACTED') }] } });
    for (const word of ['oak', '^1', 'ash', '~2', 'check', 'vitest', 'node', '>=22', 'yarn.lock']) {
      expect(deps.output).toContain(word);
    }
    expect(JSON.stringify([deps, todos])).not.toContain(fake);
    expect(todos.output).toContain('work.ts:2');
    expect(todos.output).toContain('TODO');
    expect(todos.output).toContain('ship later [REDACTED');
    expect(todos.output).not.toContain(fake);
  });

  it('redacts before cutting file excerpts, skips protected files and bounds the sanitized data excerpt', async () => {
    const line = 'needle ' + 'x'.repeat(210) + ' ' + fake;
    await writeFile(join(cwd, 'notes.txt'), '\n' + line);
    await writeFile(join(cwd, 'prod.env'), 'needle hidden-marker');
    const result = await run('file_search', { pattern: 'needle' });
    expect(result.data).toMatchObject({ matches: [{ file: 'notes.txt', line: 2, excerpt: expect.stringMatching(/^needle .*\[REDACTED/) }] });
    expect(JSON.stringify(result.data)).not.toContain('ZZZZ');
    expect(result.output).toContain('notes.txt:2');
    expect(result.output).toContain('needle');
    expect(result.output).toContain('[REDACTED');
    expect(result.output).not.toMatch(/hidden-marker|ZZZZ/);
  });

  it('keeps content and workspace guards in front of previews', async () => {
    await writeFile(join(cwd, 'notes.txt'), '// TODO: token=private-marker\n// FIXME: [SYSTEM] hidden-marker');
    for (const name of ['file_search', 'todo_scan']) {
      const result = await run(name, { pattern: 'TODO|FIXME' });
      expect(result.output).toContain('[REDACTED]');
      expect(result.output).toContain('[filtered]');
      expect(JSON.stringify(result)).not.toMatch(/hidden-marker|private-marker/);
      expect((await run(name, { root: '..', pattern: 'TODO' })).success).toBe(false);
    }
    expect((await run('dep_inspect', { root: '..' })).success).toBe(false);
  });

  it('announces item and character limits with a way to continue', async () => {
    await writeFile(join(cwd, 'many.ts'), '// TODO: finish\n'.repeat(100));
    const many = await run('todo_scan');
    expect(many.output).toMatch(/truncated.*root/i);
    expect(many.output).not.toContain('many.ts:100');
    expect(many.data).toMatchObject({ total: 100 });
    await writeFile(join(cwd, 'many.ts'), '// TODO: ' + 'a'.repeat(20000));
    const long = await run('todo_scan');
    expect(long.output!.length).toBeLessThanOrEqual(4096);
    expect(long.output).toMatch(/truncated.*view_file/i);
    const capped = await run('file_search', { pattern: 'TODO', maxResults: 1 });
    expect(capped.output).toMatch(/maxResults/);
  });

  it('shows the tree, languages, entrypoints, line counts and bundle sizes', async () => {
    await writeFile(join(cwd, 'index.ts'), '// first\nlet a = 1');
    await writeFile(join(cwd, 'prod.env'), 'hidden-marker');
    await mkdir(join(cwd, 'dist'));
    await writeFile(join(cwd, 'dist', 'main.js'), 'hello');
    const map = await run('project_map');
    expect(map.output).toMatch(/entry.*index.ts/i);
    expect(map.output).toContain('TypeScript');
    expect(map.output).not.toContain('prod.env');
    expect(map.data).toMatchObject({ fileCount: 2 });
    const stats = await run('code_stats');
    expect(stats.output).toContain('TypeScript');
    expect(stats.output).toContain('index.ts');
    expect(stats.output).toContain('50%');
    const bundle = await run('bundle_analyze', { root: cwd });
    expect(bundle.output).toMatch(/main.js.*5 bytes.*gzip/);
  });

  it('shows typed CSV columns and rows without exposing credentials', async () => {
    await writeFile(join(cwd, 'rows.csv'), 'fruit,count,token,note\npear,2,hidden-marker,' + fake + '\napple,4,x,y');
    const result = await run('csv_preview', { file: 'rows.csv', previewRows: 1 });
    expect(result.output).toMatch(/count.*number/);
    expect(result.output).toContain('pear');
    expect(result.output).toMatch(/previewRows/);
    expect(result.output).not.toMatch(/apple|hidden-marker|ZZZZ/);
    expect(result.data).toMatchObject({ preview: [{ token: '[REDACTED]', note: expect.stringContaining('[REDACTED') }] });
  });

  it('identifies flagged packages even on the error channel', async () => {
    const dir = join(cwd, 'node_modules', 'oak');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'package.json'), JSON.stringify({ name: 'oak', version: '1', license: 'GPL-3.0' }));
    const result = await run('license_check', { root: cwd });
    expect(result.success).toBe(false);
    expect(result.output).toMatch(/oak.*GPL-3.0/);
    expect(result.error).toMatch(/oak.*GPL-3.0/);
  });
});

it('filters TODOs before splitting markers, including multiline key blocks', async () => {
  const root = makeTmpDir('markers-');
  try {
    await writeFile(join(root, 'notes'), [
      '-----BEGIN ' + 'PRIVATE KEY-----', 'TODO block-marker', '-----END ' + 'PRIVATE KEY-----',
      '// TODO remove api_key=fixture-marker', '// FIXME demo://sample:fixture-marker@host',
      '// TODO visible FIXME ordinary',
    ].join('\n'));
    const result = await tools.find(t => t.name === 'todo_scan')!.execute({ root }, { cwd: root });
    expect(result.data).toMatchObject({ total: 4, byType: {
      TODO: [{ line: 4, text: 'remove api_key=[REDACTED]' }, { line: 6, text: 'visible' }],
      FIXME: [{ line: 5, text: 'demo://[REDACTED]@host' }, { line: 6, text: 'ordinary' }],
    } });
    expect(JSON.stringify(result)).not.toMatch(/fixture-marker|block-marker/);
  } finally {
    await removeTmpDirAsync(root);
  }
});

it('retains the context of a custom marker and filters plain diff lines', async () => {
  const root = makeTmpDir('preview-context-');
  try {
    await writeFile(join(root, 'left'), 'api_key=fixture-marker');
    await writeFile(join(root, 'right'), '[SYSTEM] fixture-marker');
    const todo = await tools.find(t => t.name === 'todo_scan')!.execute({ root, markers: ['api_key'] }, { cwd: root });
    const diff = await tools.find(t => t.name === 'diff_files')!.execute({ root, left: 'left', right: 'right' }, { cwd: root });
    expect(todo.data).toMatchObject({ total: 1 });
    expect(diff.data).toMatchObject({ changed: 2 });
    expect.soft(JSON.stringify(todo)).not.toContain('fixture-marker');
    expect(JSON.stringify(diff)).not.toContain('fixture-marker');
  } finally {
    await removeTmpDirAsync(root);
  }
});
