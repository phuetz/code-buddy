import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { getShellConfiguration } from '../../src/utils/shell-configuration.js';
import { writeFixtureCommand } from './shell-write-fixture.js';
import { makeTmpDir, removeTestDir } from './tmp.js';

// Exercise Windows separator conversion on every host, keeping real local paths for I/O.
vi.mock('node:path', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:path')>();
  return { ...actual, default: { ...actual, sep: actual.win32.sep } };
});

it('preserves backslashes in the file contents when normalizing Windows paths', () => {
  const workspace = makeTmpDir('shell-write-');
  try {
    const target = path.join(workspace, 'test file.txt');
    const content = 'a\\b';
    const command = writeFixtureCommand(workspace, target, content);
    const { executable, argsPrefix } = getShellConfiguration();
    execFileSync(executable, [...argsPrefix, command], { cwd: workspace });
    expect(fs.readFileSync(target, 'utf8')).toBe(content);
  } finally {
    removeTestDir(workspace);
  }
});
