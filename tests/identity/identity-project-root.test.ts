import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { IdentityManager } from '../../src/identity/identity-manager.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

let root: string;
let project: string;
let nested: string;
let globalDir: string;

beforeEach(() => {
  root = makeTmpDir('identity-git-root-');
  project = path.join(root, 'project');
  nested = path.join(project, 'nested');
  globalDir = path.join(root, 'global');
  mkdirSync(path.join(project, '.git'), { recursive: true });
  mkdirSync(nested);
  mkdirSync(globalDir);
  writeIdentity(path.join(project, '.codebuddy'), 'project fixture');
  writeIdentity(globalDir, 'global fixture');
});

afterEach(() => {
  if (process.env.CODEBUDDY_KEEP_QA_ARTIFACTS !== 'true') removeTestDir(root);
});

function writeIdentity(directory: string, content: string): void {
  mkdirSync(directory, { recursive: true });
  writeFileSync(path.join(directory, 'SOUL.md'), content);
}

it('inherits the Git-root identity before the global profile', async () => {
  const manager = new IdentityManager({ globalDir });
  await manager.load(nested);
  expect(manager.get('SOUL.md')).toMatchObject({ content: 'project fixture', source: 'project' });

  writeIdentity(path.join(nested, '.codebuddy'), 'nested fixture');
  await manager.load(nested);
  expect(manager.get('SOUL.md')).toMatchObject({ content: 'nested fixture', source: 'project' });
});

it('stops at a nested repository boundary', async () => {
  mkdirSync(path.join(nested, '.git'));
  const manager = new IdentityManager({ globalDir });

  await manager.load(nested);
  expect(manager.get('SOUL.md')).toMatchObject({ content: 'global fixture', source: 'global' });
});
