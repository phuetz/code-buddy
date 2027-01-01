import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assertWorkspaceReadTree, workspaceFileRefusal } from '../../src/security/workspace-file-policy.js';

describe('workspace file policy', () => {
  let root = '';
  beforeEach(() => { root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-policy-'))); });
  afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });

  it('lets an operator read a stored credential without letting it be written', () => {
    vi.stubEnv('CODEBUDDY_HOME', path.join(root, 'profile'));
    const file = path.join(root, 'profile', 'codex-auth.json');
    expect(workspaceFileRefusal(file, 'write', root)).not.toBeNull();
    vi.stubEnv('CODEBUDDY_ALLOW_SECRET_FILE_READ', 'true');
    expect(workspaceFileRefusal(file, 'read', root)).toBeNull();
    expect(workspaceFileRefusal(file, 'write', root)).not.toBeNull();
  });

  it('keeps refusing to write a project secret without that permission', () => {
    expect(workspaceFileRefusal('.env', 'write', root)).not.toBeNull();
  });

  it('walks the source tree of the named workspace, not of the current folder', () => {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', 'a.txt'), 'a');
    expect(() => assertWorkspaceReadTree('src', root)).not.toThrow();
    fs.symlinkSync(path.join(root, 'src', 'a.txt'), path.join(root, 'src', 'link'));
    expect(() => assertWorkspaceReadTree('src', root)).toThrow(/link/);
  });
});
