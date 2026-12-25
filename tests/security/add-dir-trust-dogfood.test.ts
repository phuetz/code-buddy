import { afterEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
import { TrustFolderManager } from '../../src/security/trust-folders.js';
const dirs: string[] = [];
const originalCwd = process.cwd();
afterEach(() => {
  process.chdir(originalCwd);
  vi.restoreAllMocks();
  dirs.splice(0).forEach(p => rmSync(p, { recursive: true, force: true }));
});
it('trusts an explicit add-dir for this session only, including new children', () => {
  const container = mkdtempSync(join(tmpdir(), 'add-dir-'));
  dirs.push(container);
  const cwd = join(container, 'cwd');
  const root = join(container, 'target');
  const outside = join(container, 'outside');
  mkdirSync(cwd);
  mkdirSync(root);
  mkdirSync(outside);
  process.chdir(realpathSync(cwd));
  const trust = new TrustFolderManager(); trust.setEnforcement(true);
  expect(trust.isTrusted(join(root, 'rapport.txt'))).toBe(false);
  expect(trust.trustSessionFolder(root)).toBe(true);
  expect(trust.isTrusted(join(root, 'rapport.txt'))).toBe(true);
  expect(new TrustFolderManager().getTrustedFolders()).not.toContain(realpathSync(root));
  symlinkSync(realpathSync(outside), join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir');
  expect(trust.isTrusted(join(root, 'escape', 'new-file'))).toBe(false);
});
it('refuses a forbidden root', () => {
  const trust = new TrustFolderManager();
  expect(trust.trustSessionFolder(homedir())).toBe(false);
});
