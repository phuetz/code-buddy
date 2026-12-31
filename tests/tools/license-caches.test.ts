import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { LicenseCheckTool } from '../../src/tools/license-check-tool.js';
import { makeTmpDir, removeTmpDirAsync } from '../helpers/tmp.js';

let root: string;
let modules: string;
beforeEach(async () => {
  root = makeTmpDir('license-caches-');
  modules = join(root, 'node_modules');
  await mkdir(join(modules, 'oak'), { recursive: true });
  await writeFile(join(modules, 'oak', 'package.json'), JSON.stringify({ name: 'oak', license: 'MIT' }));
});
afterEach(() => removeTmpDirAsync(root));

it('counts a pnpm workspace directory once but rejects a linked package manifest', async () => {
  const workspace = join(root, 'workspace');
  const store = join(modules, '.pnpm', 'fixture', 'node_modules');
  await mkdir(store, { recursive: true });
  await mkdir(workspace);
  await writeFile(join(workspace, 'package.json'), '{"name":"fixture-workspace","license":"MIT"}');
  for (const dir of [store, modules]) await symlink(workspace, join(dir, 'workspace'), 'junction');
  const tool = new LicenseCheckTool();
  expect((await tool.execute({ root })).data).toMatchObject({ total: 2, skipped: 0, incomplete: false });
  await mkdir(join(modules, 'elm'));
  await symlink(join(modules, 'oak', 'package.json'), join(modules, 'elm', 'package.json'), 'file');
  const result = await tool.execute({ root });
  expect(result.data).toMatchObject({ total: 2, skipped: 1, incomplete: true });
  expect(result.success).toBe(false);
});

it('rejects a launcher chain even when the final file is ordinary', async () => {
  await mkdir(join(modules, '.bin'));
  await writeFile(join(root, 'meta.json'), '{}');
  await symlink(join(root, 'meta.json'), join(root, 'package.json'), 'file');
  await symlink(join(root, 'package.json'), join(modules, '.bin', 'launcher'), 'file');
  expect((await new LicenseCheckTool().execute({ root })).data).toMatchObject({ skipped: 1, incomplete: true });
});

it.each(['.vite', '.vitest', '.turbo'])('recognizes %s build output without packages', async cache => {
  const dir = join(modules, cache, cache === '.vite' ? 'deps' : 'results');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'summary.json'), '{}');
  if (cache === '.vite') await writeFile(join(dir, 'package.json'), '{"type":"module"}');
  const result = await new LicenseCheckTool().execute({ root });
  expect(result.success, result.error).toBe(true);
  expect(result.data).toMatchObject({ total: 1, skipped: 0, incomplete: false });
});

it.each(['package', 'broken', 'link', 'unknown'])('keeps an incomplete audit for %s content', async kind => {
  const cache = join(modules, kind === 'unknown' ? '.other' : '.vite');
  if (kind === 'link') await symlink(join(modules, 'oak'), cache, 'junction');
  else {
    const dir = join(cache, 'deps');
    await mkdir(dir, { recursive: true });
    if (kind !== 'unknown') await writeFile(join(dir, 'package.json'), kind === 'broken' ? '{' : '{"name":"elm"}');
  }
  const result = await new LicenseCheckTool().execute({ root });
  expect(result.success).toBe(false);
  expect(result.data).toMatchObject({ total: 1, skipped: 1, incomplete: true });
});

it.each([
  ['package in .cache', '.cache', 'package'],
  ['linked .cache', '.cache', 'link'],
  ['linked .bin', '.bin', 'link'],
  ['package below .bin', '.bin/fixture', 'package'],
  ['package in scoped .cache', '@scope/.cache', 'package'],
  ['package in store .cache', '.pnpm/fixture/node_modules/.cache', 'package'],
] as const)('keeps an incomplete audit for %s', async (_label, relative, kind) => {
  const cache = join(modules, ...relative.split('/'));
  if (kind === 'link') {
    await symlink(join(modules, 'oak'), cache, 'junction');
  } else {
    await mkdir(cache, { recursive: true });
    await writeFile(join(cache, 'package.json'), JSON.stringify({ name: 'elm', license: 'AGPL-3.0' }));
  }
  const result = await new LicenseCheckTool().execute({ root });
  expect(result.success).toBe(false);
  expect(result.data).toMatchObject({ total: 1, skipped: 1, incomplete: true });
});

it('does not classify a linked manifest as a launcher', async () => {
  const bin = join(modules, '.bin');
  await mkdir(bin);
  await symlink(join(modules, 'oak', 'package.json'), join(bin, 'package.json'), 'file');
  const result = await new LicenseCheckTool().execute({ root });
  expect(result.data).toMatchObject({ skipped: 1, incomplete: true });
});

it('recognizes regular files and in-tree file links as package launchers', async () => {
  const bin = join(modules, '.bin');
  await mkdir(bin);
  await writeFile(join(bin, 'oak.cmd'), '@echo off');
  await writeFile(join(modules, 'oak', 'cli.js'), '');
  await symlink(join(modules, 'oak', 'cli.js'), join(bin, 'oak'), 'file');
  const result = await new LicenseCheckTool().execute({ root });
  expect(result.success, result.error).toBe(true);
  expect(result.data).toMatchObject({ total: 1, skipped: 0, incomplete: false });
});

it('compares canonical paths when a parent of the project is an alias', async () => {
  const parent = join(root, 'parent');
  await mkdir(join(parent, 'project', 'node_modules', '.bin'), { recursive: true });
  const alias = join(root, 'alias');
  await symlink(parent, alias, 'junction');
  const project = join(alias, 'project');
  await writeFile(join(project, 'cli.js'), '');
  await symlink(join(project, 'cli.js'), join(project, 'node_modules', '.bin', 'oak'), 'file');
  const result = await new LicenseCheckTool().execute({ root: project });
  expect(result.success, result.error).toBe(true);
  expect(result.data).toMatchObject({ skipped: 0, incomplete: false });
});

it('refuses a launcher pointing to a manifest under another name', async () => {
  await mkdir(join(modules, '.bin'));
  await symlink(join(modules, 'oak', 'package.json'), join(modules, '.bin', 'manifest'), 'file');
  const result = await new LicenseCheckTool().execute({ root });
  expect(result.success).toBe(false);
  expect(result.data).toMatchObject({ skipped: 1, incomplete: true });
});
