import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join, parse } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { resolveFileSearchRoot } from '../../src/tools/file-search-tool.js';
import { createAuthoredExtraTools } from '../../src/tools/registry/authored-extra-tools.js';
import { searchFilterArgs } from '../../src/tools/search-diagnostics.js';
import { makeTmpDir, removeTmpDirAsync } from '../helpers/tmp.js';

let cwd: string;
beforeEach(() => { cwd = makeTmpDir('project-limits-'); });
afterEach(() => removeTmpDirAsync(cwd));
const tools = createAuthoredExtraTools();
const tool = (name: string) => tools.find(t => t.name === name)!;
const run = (name: string, args = {}) => tool(name).execute({ root: '.', ...args }, { cwd });

it.each(['gi', 'y'])('resets %s on each line and detects an exact limit', async flags => {
  await writeFile(join(cwd, 'a'), 'hit\nhit');
  const result = await run('file_search', { pattern: 'hit', flags, maxResults: 2 });
  expect(result.output).toContain('Found 2');
  expect(result.output).not.toMatch(/truncated/i);
  expect((await run('file_search', { pattern: 'hit', maxResults: 1 })).output).toMatch(/truncated/i);
});

it('keeps the location of huge lines and valid Unicode in excerpts', async () => {
  await writeFile(join(cwd, 'a'), 'x'.repeat(239) + '📁' + 'x'.repeat(65295) + '\n' + 'x'.repeat(65537));
  const result = await run('file_search', { pattern: 'x' });
  expect.soft(result.output).toContain('a:1');
  expect(result.output).toContain('a:2: [Long line omitted');
  expect(result.data).toMatchObject({ matches: [
    { line: 1, excerpt: 'x'.repeat(239) },
    { line: 2, excerpt: '[Long line omitted; use view_file]' },
  ] });
});

it('distinguishes a display limit from a search limit', async () => {
  await writeFile(join(cwd, 'a'), 'hit\n'.repeat(45));
  const result = await run('file_search', { pattern: 'hit' });
  expect(result.output).toMatch(/truncated/i);
  expect(result.output).not.toMatch(/raise maxResults/i);
});

it('normalizes Windows separators without breaking glob groups', () => {
  const args = searchFilterArgs({ includePattern: 'src\\{a,b}\\*.ts,src\\[x,y].ts,dir1\\,dir2\\' });
  expect(args).toEqual(expect.arrayContaining(['src/{a,b}/*.ts', 'src/[x,y].ts', 'dir1/', 'dir2/']));
});

it('ignores empty filters and does not invert exclusions', () => {
  const args = searchFilterArgs({ includePattern: ',', excludePattern: '!*.tmp', fileTypes: [' '] });
  expect(args).not.toContain('--type');
  expect(args).not.toContain(',');
  expect(args).toContain('!*.tmp');
});

it.each(['file_search', 'bundle_analyze', 'license_check'])('rejects missing input to %s', async name => {
  await expect(tool(name).execute(null as never, { cwd })).resolves.toMatchObject({ success: false });
});

it('also validates an implicit search root', async () => {
  await expect(resolveFileSearchRoot(undefined, parse(cwd).root)).rejects.toThrow(/root/i);
  await expect(resolveFileSearchRoot('..', cwd)).rejects.toThrow(/workspace/i);
});

it('reports counts at the requested depth and filters protected names', async () => {
  await mkdir(join(cwd, 'sub'));
  await writeFile(join(cwd, 'sub', 'deep.ts'), '');
  await writeFile(join(cwd, 'prod.env'), 'sample');
  const result = await run('project_map', { maxDepth: 1 });
  expect(result.output).toMatch(/truncated.*depth/i);
  expect(result.data).toMatchObject({ depthLimited: true });
  expect(JSON.stringify(result.data)).not.toContain('prod.env');
});

async function pkg(dir: string, name: string, license: unknown) {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'package.json'), JSON.stringify({ name, license }));
}

it('reads pnpm, nested packages and linked workspaces once, including object licenses', async () => {
  const modules = join(cwd, 'node_modules');
  const workspace = join(cwd, 'packages', 'oak');
  await pkg(workspace, 'oak', { type: 'GPL-3.0' });
  await pkg(join(workspace, 'node_modules', 'elm'), 'elm', 'MIT');
  await pkg(join(modules, '.pnpm', 'ash@1', 'node_modules', '@test', 'ash'), 'ash', 'AGPL-3.0');
  await symlink(workspace, join(modules, 'oak'), 'junction');
  await symlink(workspace, join(workspace, 'node_modules', 'again'), 'junction');
  const result = await run('license_check');
  expect(result.error).toMatch(/oak@/);
  expect(result.error).toMatch(/ash@/);
  expect(result.data).toMatchObject({ total: 3, incomplete: false });
});

it('marks a partial audit and never imports an external package', async () => {
  const root = join(cwd, 'project');
  const modules = join(root, 'node_modules');
  await pkg(join(cwd, 'outside'), 'outside', 'AGPL');
  await mkdir(join(modules, 'bad'), { recursive: true });
  await writeFile(join(modules, 'bad', 'package.json'), '{');
  await symlink(join(cwd, 'outside'), join(modules, 'external'), 'junction');
  const result = await run('license_check', { root });
  expect(result.success).toBe(false);
  expect(result.error).toMatch(/incomplete/i);
  expect(result.data).toMatchObject({ total: 0, incomplete: true, skipped: 2 });
});

it('counts each TODO marker on the same line', async () => {
  await writeFile(join(cwd, 'a'), '// TODO: first FIXME: second');
  expect((await run('todo_scan')).data).toMatchObject({ total: 2, byType: {
    TODO: [{ text: 'first' }], FIXME: [{ text: 'second' }],
  } });
});

it('keeps environment diagnostics readable with a null manifest', async () => {
  await writeFile(join(cwd, 'package.json'), 'null');
  const result = await run('env_doctor');
  expect(result.output).toMatch(/Node .*\nLM Resizer/);
  expect(result.output).toMatch(/invalid package.json/i);
  expect(result.output).not.toContain('undefined');
});

it('offers a usable next step for long CSV and bundle previews', async () => {
  await mkdir(join(cwd, 'dist'));
  for (let i = 0; i < 45; i++) await writeFile(join(cwd, 'dist', String(i)), 'x');
  await writeFile(join(cwd, 'rows.csv'), 'name\n' + 'oak\n'.repeat(45));
  for (const result of [await run('csv_preview', { file: 'rows.csv', previewRows: 45 }), await run('bundle_analyze', { limit: 45 })]) {
    expect(result.output).toMatch(/truncated/i);
    expect(result.output).not.toMatch(/raise/i);
  }
});

async function localTool(name: 'eslint' | 'prettier', code: string) {
  const bin = join(cwd, 'node_modules', '.bin');
  const js = join(cwd, 'node_modules', name, 'bin');
  await mkdir(bin, { recursive: true });
  await mkdir(js, { recursive: true });
  await writeFile(join(bin, name), '#!/usr/bin/env node\n' + code, { mode: 0o755 });
  await writeFile(join(bin, name + '.cmd'), '@exit /b 2\r\n');
  const script = name === 'eslint' ? 'eslint.js' : 'prettier.cjs';
  await writeFile(join(js, script), code);
  await writeFile(join(js, '..', 'package.json'), JSON.stringify({ name, bin: { [name]: 'bin/' + script } }));
}

it('does not trust a partial clean ESLint report after exit 2', async () => {
  await localTool('eslint', 'console.log(JSON.stringify([{errorCount:0}])); process.exitCode = 2;');
  const result = await tool('lint_project').execute({ root: cwd });
  expect(result.success).toBe(false);
  expect(result.error).toMatch(/exit.*2/i);
});

it('does not turn a filtered error into a clean lint result on exit zero', async () => {
  await localTool('eslint', 'console.log(JSON.stringify([{filePath:".env",errorCount:1,messages:[]}]))');
  const result = await tool('lint_project').execute({ root: cwd });
  expect(result.data).toMatchObject({ errorCount: 0, files: [] });
  expect(result.success).toBe(false);
  expect(result.error).toMatch(/filtered/i);
  expect(JSON.stringify(result)).not.toContain('.env');
});

it('counts only lint reports that remain visible after workspace filtering', async () => {
  const protectedFile = join(cwd, 'prod.env');
  const visibleFile = join(cwd, 'visible.ts');
  await localTool('eslint', `console.log(JSON.stringify([
    { filePath: ${JSON.stringify(protectedFile)}, errorCount: 1, warningCount: 0,
      messages: [{ severity: 2, message: "hidden" }] },
    { filePath: ${JSON.stringify(visibleFile)}, errorCount: 0, warningCount: 1,
      messages: [{ severity: 1, message: "visible" }] }
  ])); process.exitCode = 1;`);
  const result = await tool('lint_project').execute({ root: cwd });
  expect(result.data).toMatchObject({
    errorCount: 0,
    warningCount: 1,
    files: [{ filePath: 'visible.ts', errors: 0, warnings: 1 }],
  });
  expect(result.output).toMatch(/0 error\(s\), 1 warning\(s\) in 1 file\(s\)/);
});

it.each(['lint_project', 'format_project'])('filters the missing-binary root from %s data', async name => {
  const root = join(cwd, 'token=fixture-marker');
  await mkdir(root);
  const result = await tool(name).execute({ root });
  expect(result.success).toBe(false);
  expect(result.data).toMatchObject({ root: expect.stringContaining('[REDACTED]'), missing: true });
  expect(JSON.stringify(result.data)).not.toContain('fixture-marker');
});

it('does not count Prettier diagnostics and unchanged files', async () => {
  await localTool('prettier', 'console.log("a.ts 3ms\\nb.ts 1ms (unchanged)"); console.error("[error] parse failed\\n[error] 1 | source"); process.exitCode=2;');
  const result = await tool('format_project').execute({ root: cwd, write: true });
  expect(result.data).toMatchObject({ files: ['a.ts'] });
  expect(result.error).toMatch(/parse failed/);
});

it.each(['eslint', 'prettier'] as const)('reports incomplete %s timeouts', async name => {
  await localTool(name, 'setTimeout(() => {}, 8000);');
  const result = await tool(name === 'eslint' ? 'lint_project' : 'format_project').execute({ root: cwd, timeoutMs: 1000 });
  expect(result.error).toMatch(/timed out[\s\S]*truncated/i);
});

it('reports unknown licenses and distinguishes a complete permissive audit', async () => {
  const dir = join(cwd, 'node_modules', 'oak');
  await pkg(dir, 'oak', undefined);
  const unknown = await run('license_check');
  expect(unknown.error).toMatch(/incomplete/i);
  expect(unknown.data).toMatchObject({ incomplete: true, unknown: 1 });
  await pkg(dir, 'oak', 'MIT');
  const complete = await run('license_check');
  expect(complete.success).toBe(true);
  expect(complete.data).toMatchObject({ incomplete: false, unknown: 0, skipped: 0 });
});

it('does not suggest increasing a CSV limit at the last available row', async () => {
  await writeFile(join(cwd, 'rows.csv'), 'name\n' + 'oak\n'.repeat(41));
  const result = await run('csv_preview', { file: 'rows.csv', previewRows: 39 });
  expect(result.output).toMatch(/truncated/i);
  expect(result.output).not.toMatch(/raise/i);
});

it.each(['GPLv3', 'AGPLv3', 'LGPLv2.1', 'SSPLv1', 'UNLICENSED', 'MPL-2.0', 'EUPL', 'CC-BY-NC-4.0'])(
  'flags %s for review', async license => {
    await pkg(join(cwd, 'node_modules', 'oak'), 'oak', license);
    expect((await run('license_check')).success).toBe(false);
  });

it('reports Bun packages, legacy license arrays, unknown labels and uninspected stores', async () => {
  const modules = join(cwd, 'node_modules');
  await pkg(join(modules, '.bun', 'elm@1', 'node_modules', 'elm'), 'elm', 'GPL-3.0');
  await pkg(join(modules, 'ash'), 'ash', undefined);
  await mkdir(join(modules, 'oak'));
  await writeFile(join(modules, 'oak', 'package.json'), JSON.stringify({ name: 'oak', licenses: [{ type: 'GPL-3.0' }] }));
  await mkdir(join(modules, '.other'));
  const result = await run('license_check');
  expect.soft(result.data).toMatchObject({ total: 3, skipped: 1, unknown: 1 });
  expect.soft(result.output).toContain('ash@');
  expect.soft(result.output).toContain('elm@');
  expect(result.output).toMatch(/oak@.*GPL/);
});

it('rejects empty marker lists, unterminated CSV fields and reports broken manifests', async () => {
  await writeFile(join(cwd, 'broken.csv'), 'name\n"unterminated');
  await writeFile(join(cwd, 'package.json'), '{');
  expect.soft((await run('todo_scan', { markers: [] })).success).toBe(false);
  expect.soft((await run('csv_preview', { file: 'broken.csv' })).success).toBe(false);
  expect(await run('env_doctor')).toMatchObject({ success: false, data: { invalidManifest: true } });
});

it('resolves relative roots in the session for local checks', async () => {
  await localTool('eslint', 'console.log("[]");');
  await localTool('prettier', 'console.log("checked");');
  for (const name of ['lint_project', 'format_project']) {
    const result = await run(name);
    expect.soft(result.success, result.error).toBe(true);
    expect.soft((await run(name, { root: '..' })).error).toMatch(/workspace/);
  }
  await writeFile(join(cwd, 'a'), 'needle');
  expect((await run('file_search', { root: ' . ', pattern: 'needle' })).success).toBe(true);
});

it.each(['dep_inspect', 'env_doctor', 'license_check', 'project_map', 'code_stats', 'bundle_analyze',
  'lint_project', 'format_project', 'scaffold_app', 'file_search', 'diff_files', 'todo_scan', 'csv_preview'])(
  'filters structured preview fields in %s', async name => {
    const file = 'token=fixture-marker.txt';
    const manifest = JSON.stringify({ name: 'oak', license: 'MIT', version: 'token=fixture-marker',
      scripts: { check: 'echo token=fixture-marker', [file]: 'echo ok' }, main: file });
    await writeFile(join(cwd, 'package.json'), manifest);
    await writeFile(join(cwd, file), 'TODO ordinary');
    await mkdir(join(cwd, 'node_modules', 'oak'), { recursive: true });
    await writeFile(join(cwd, 'node_modules', 'oak', 'package.json'), manifest);
    await mkdir(join(cwd, 'dist'));
    await writeFile(join(cwd, 'dist', file), 'ordinary');
    if (name === 'lint_project') await localTool('eslint',
      'console.log(JSON.stringify([{filePath:"a.ts",errorCount:1,messages:[{message:"token=fixture-marker"}]}]))');
    if (name === 'format_project') await localTool('prettier', 'console.log("[warn] token=fixture-marker.txt")');
    const result = await run(name, { pattern: 'TODO', left: file, right: 'package.json', file,
      template: 'node-cli', targetDir: join(cwd, file + '-app'), vars: { binName: 'demo', description: 'Demo', author: 'Test' } });
    expect(result.data, result.error).toBeDefined();
    expect(JSON.stringify(result.data)).not.toContain('fixture-marker');
    expect(result.output).not.toContain('fixture-marker');
  });

it('uses the full ESLint source to protect an isolated diagnostic on a private line', async () => {
  const source = ['-----BEGIN ' + 'PRIVATE KEY-----', 'fixture-marker', '-----END ' + 'PRIVATE KEY-----', 'public'].join('\n');
  await writeFile(join(cwd, 'block.ts'), source);
  const report = [{ filePath: join(cwd, 'block.ts'), source, errorCount: 2, messages: [
    { severity: 2, line: 2, message: 'Unexpected fixture-marker' },
    { severity: 2, line: 4, message: 'public diagnostic' },
  ] }];
  await localTool('eslint', `console.log(JSON.stringify(${JSON.stringify(report)})); process.exitCode = 1;`);
  const result = await tool('lint_project').execute({ root: cwd });
  expect(result.output).toContain('public diagnostic');
  expect(result.data).toMatchObject({ errorCount: 2 });
  expect(JSON.stringify(result)).not.toContain('marker');
});
