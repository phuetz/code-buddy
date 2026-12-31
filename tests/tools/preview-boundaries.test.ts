import { link, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { formatToolResultForRecovery } from '../../src/context/restorable-compression.js';
import { createAuthoredExtraTools } from '../../src/tools/registry/authored-extra-tools.js';
import { ToolPreview } from '../../src/tools/tool-preview.js';
import { makeTmpDir, removeTmpDirAsync } from '../helpers/tmp.js';

let cwd: string;
beforeEach(() => { cwd = makeTmpDir('preview-'); });
afterEach(() => removeTmpDirAsync(cwd));
const tools = createAuthoredExtraTools();
const diff = async (a: string, b: string) => {
  await writeFile(join(cwd, 'left'), a);
  await writeFile(join(cwd, 'right'), b);
  return tools.find(t => t.name === 'diff_files')!.execute({ root: cwd, left: 'left', right: 'right' }, { cwd });
};

it.each(['demo://sample:a@tail-marker@host/path', 'secret: first\ntail-marker',
  '--passwd tail-marker', '--apikey tail-marker', '--api_key tail-marker', '--cookie tail-marker',
  '-u sample:tail-marker', 'private_key=tail-marker', 'access_key=tail-marker',
])('protects the entire preview value %s', value => {
  const view = new ToolPreview();
  view.add(value);
  expect(view.render('test', '')).not.toContain('tail-marker');
});

it('keeps type declarations and documentation readable', () => {
  const view = new ToolPreview();
  const code = 'type Login = { password: string; token: Token }; // password reset documentation';
  view.add(code);
  expect(view.render('test', '')).toContain(code);
});

it('filters multiline CSV credentials before joining cells', async () => {
  await writeFile(join(cwd, 'data.csv'), 'name,auth,private_key,notes\noak,marker1,"marker2\nmarker3","secret: first\nmarker4"');
  const result = await tools.find(t => t.name === 'csv_preview')!.execute({ file: 'data.csv' }, { cwd });
  expect(result.output).toContain('oak');
  expect(formatToolResultForRecovery(result)).not.toContain('marker');
});

it('clips rows and headings at a code point boundary', () => {
  const view = new ToolPreview();
  view.add('x'.repeat(511) + '📁');
  const output = view.render('h'.repeat(639) + '📁', '');
  expect(output).not.toMatch(/[\uD800-\uDFFF]/u);
  expect(output.match(/…/g)).toHaveLength(2);
});

it('counts only the insertion into an empty file', async () => {
  expect((await diff('', 'one')).data).toMatchObject({ changed: 1 });
});

it('redacts and bounds the diff observation', async () => {
  const result = await diff('password: string', 'access_key=tail-marker\n' + 'new\n'.repeat(900));
  expect(result.output).toContain('-password: string');
  expect(result.output).not.toContain('tail-marker');
  expect(result.output).toMatch(/truncated/i);
  expect(result.output!.length).toBeLessThan(4096);
});

it('refuses oversized LCS tables', async () => {
  const result = await diff('x\n'.repeat(2100), 'y\n'.repeat(2100));
  expect(result.error).toMatch(/limit/i);
});

it('checks the workspace policy before comparing files', async () => {
  await writeFile(join(cwd, 'source'), 'sample');
  await link(join(cwd, 'source'), join(cwd, 'left'));
  expect((await diff('sample', 'other')).success).toBe(false);
});

it('keeps type aliases and option documentation readable', () => {
  const view = new ToolPreview();
  const lines = ['type Password = string;', 'interface Input { token: AccessToken; }', 'Usage: --password <value>'];
  lines.forEach(line => view.add(line));
  expect(view.render('test', '')).toContain(lines.join('\n'));
});

it('scrubs complete key blocks before splitting a diff into rows', async () => {
  const block = ['-----BEGIN ' + 'PRIVATE KEY-----', 'body-marker', '-----END ' + 'PRIVATE KEY-----'];
  const result = await diff('ordinary', block.join('\n'));
  expect(result.output).not.toContain('body-marker');
  expect(result.data).toMatchObject({ changed: 4 });
});

it.each(['demo://sample:a/tail-marker@host', 'key=tail-marker', 'jwt=tail-marker',
  'bearer: tail-marker', 'signing_key=tail-marker', 'encryption_key=tail-marker', 'client_key=tail-marker',
  'password: ExamplePassword', 'api_key: ExampleKey', 'token: ExampleToken'])(
  'masks fields outside type declarations (%s)', value => {
    const view = new ToolPreview();
    view.add(value);
    expect(view.render('test', '')).not.toMatch(/tail-marker|Example/);
  });

it('ignores matches inside multiline blocks without shifting line numbers', async () => {
  const block = ['-----BEGIN ' + 'PRIVATE KEY-----', 'needle-marker', '-----END ' + 'PRIVATE KEY-----'];
  await writeFile(join(cwd, 'sample.txt'), [...block, 'needle public'].join('\n'));
  const result = await tools.find(t => t.name === 'file_search')!.execute({ pattern: 'needle' }, { cwd });
  expect(result.data).toMatchObject({ matches: [{ line: 4, excerpt: 'needle public' }] });
  expect(JSON.stringify(result)).not.toContain('needle-marker');
});

it('masks recognizable sensitive values in the first CSV row and named columns', async () => {
  await writeFile(join(cwd, 'rows.csv'), 'key=tail-marker,password,name\nordinary,other-marker,oak');
  const result = await tools.find(t => t.name === 'csv_preview')!.execute({ file: 'rows.csv' }, { cwd });
  expect(JSON.stringify(result)).not.toContain('marker');
  expect(result.output).toContain('oak');
});

it('does not expose filtered diff content through structured results', async () => {
  const result = await diff('ordinary', 'password: ExamplePassword');
  expect(JSON.stringify(result.data)).not.toContain('ExamplePassword');
});

it('counts physical lines, including an empty line but not the final terminator', async () => {
  expect.soft((await diff('', 'one\r\n')).data).toMatchObject({ changed: 1 });
  expect.soft((await diff('one\n', 'one')).data).toMatchObject({ changed: 0 });
  expect.soft((await diff('', '\n')).data).toMatchObject({ changed: 1 });
  expect((await diff('', 'x\n'.repeat(20000))).data).toMatchObject({ changed: 20000 });
  expect((await diff('', 'x\n'.repeat(20001))).success).toBe(false);
});

it('shows late changes and their location before the preview limit', async () => {
  const common = 'same\n'.repeat(80);
  const result = await diff(common + 'old', common + 'new');
  expect(result.output).toContain('-old\n+new');
  expect(result.output).toContain('81');
});
