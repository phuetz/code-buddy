import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

const main = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8');
import path from 'node:path';
import { isPathWithinRoot } from '../src/main/utils/path-containment.js';

const root = path.resolve('workspace');
const other = path.resolve('workspace-other');

function workspace(active: string | null, fallback: string | null = null) {
  const handle = vi.fn();
  const readdir = vi.fn(async () => [
    { name: 'visible', isDirectory: () => true }, { name: '.hidden', isDirectory: () => false },
  ]);
  const realpath = vi.fn(async (dir: string) => dir === path.join(root, 'link') ? other : dir);
  const handler = main.match(/ipcMain\.handle\('workspace\.readDir'[\s\S]*?\n}\);/)?.[0];
  expect(handler).toBeDefined();
  runInNewContext(stripTypeScriptTypes(handler!), {
    ipcMain: { handle }, fs: { promises: { readdir, realpath } }, resolve: path.resolve,
    isPathWithinRoot, currentWorkingDir: fallback,
    projectManager: { getActive: () => active && { workspacePath: active } },
  });
  return { read: handle.mock.calls[0]![1], readdir };
}

it('reads the active root or its descendants and filters dot files', async () => {
  for (const dir of [root, path.join(root, 'src')]) {
    const { read } = workspace(root);
    expect(await read({}, dir)).toEqual([{ name: 'visible', isDirectory: true, path: path.join(dir, 'visible') }]);
  }
});

it('refuses sibling paths, links outside the root and a missing workspace before listing', async () => {
  const { read, readdir } = workspace(root, other);
  expect(await read({}, other)).toEqual([]);
  expect(await read({}, path.join(root, 'link'))).toEqual([]);
  expect(readdir).not.toHaveBeenCalled();
  expect(await workspace(null).read({}, root)).toEqual([]);
});
