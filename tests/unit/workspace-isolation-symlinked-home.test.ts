/**
 * WorkspaceIsolation under a symlinked $HOME (macOS-style `/var` → `/private/var`,
 * or any home reached through a link): the system whitelist AND the blocked
 * secret paths must both be matched in lexical and canonical form, so a
 * whitelisted `~/.codebuddy` can never let `~/.codebuddy/credentials.enc`
 * through in its canonical spelling.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

type IsolationModule = typeof import('../../src/workspace/workspace-isolation.js');

describe('WorkspaceIsolation with a symlinked HOME', () => {
  const previousHome = process.env.HOME;
  // os.homedir() reads USERPROFILE on Windows, HOME elsewhere — redirect both.
  const previousUserProfile = process.env.USERPROFILE;
  let realHome: string;
  let linkHome: string;
  let mod: IsolationModule;

  beforeAll(async () => {
    realHome = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ws-iso-real-home-')));
    linkHome = path.join(fs.realpathSync.native(os.tmpdir()), `ws-iso-link-home-${process.pid}-${Date.now()}`);
    fs.symlinkSync(realHome, linkHome, process.platform === 'win32' ? 'junction' : 'dir');
    fs.mkdirSync(path.join(realHome, '.codebuddy'));
    fs.mkdirSync(path.join(realHome, '.ssh'));
    // BLOCKED_PATHS / SYSTEM_WHITELIST are computed from os.homedir() at import time.
    process.env.HOME = linkHome;
    process.env.USERPROFILE = linkHome;
    vi.resetModules();
    mod = await import('../../src/workspace/workspace-isolation.js');
  });

  afterAll(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    vi.resetModules();
    fs.unlinkSync(linkHome);
    fs.rmSync(realHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('still blocks protected secrets in both their lexical and canonical spelling', () => {
    expect(os.homedir()).toBe(linkHome);
    const iso = new mod.WorkspaceIsolation({
      workspaceRoot: path.join(realHome, 'project'),
      logBlockedAccess: false,
    });
    for (const home of [linkHome, realHome]) {
      const credentials = iso.validatePath(path.join(home, '.codebuddy', 'credentials.enc'));
      expect(credentials.valid).toBe(false);
      expect(credentials.reason).toBe('blocked_path');
      const sshKey = iso.validatePath(path.join(home, '.ssh', 'id_ed25519'));
      expect(sshKey.valid).toBe(false);
      expect(sshKey.reason).toBe('blocked_path');
    }
  });

  it('recognizes a lexical cwd alias only for the same project', () => {
    const root = path.join(realHome, 'app');
    fs.mkdirSync(root);
    fs.symlinkSync(realHome, path.join(root, 'outside'), process.platform === 'win32' ? 'junction' : 'dir');
    const iso = new mod.WorkspaceIsolation({ workspaceRoot: root, strictMode: true, logBlockedAccess: false });
    // POSIX getcwd normally returns the physical spelling. Model a runtime retaining the link.
    const cwd = vi.spyOn(process, 'cwd').mockReturnValue(path.join(linkHome, 'app'));
    try {
      const file = path.join('src', 'app.ts');
      expect(iso.validatePath(file, 'save', 'write')).toMatchObject({ valid: true, resolved: path.join(root, file) });
      expect(iso.validatePath(file).valid).toBe(true);
      expect(iso.isWorkspaceWrite(file)).toBe(true);
      for (const outside of ['../other', 'outside/new']) {
        expect(iso.validatePath(outside, 'save', 'write').valid).toBe(false);
        expect(iso.isWorkspaceWrite(outside)).toBe(false);
      }
      expect(iso.validatePath('.git/config', 'save', 'write').valid).toBe(false);
      cwd.mockReturnValue(linkHome);
      expect(iso.validatePath(file, 'save', 'write').valid).toBe(false);
      expect(iso.isWorkspaceWrite(file)).toBe(false);
    } finally {
      cwd.mockRestore();
    }
  });

  it('keeps whitelisting benign config in both spellings', () => {
    const iso = new mod.WorkspaceIsolation({
      workspaceRoot: path.join(realHome, 'project'),
      logBlockedAccess: false,
    });
    for (const home of [linkHome, realHome]) {
      expect(iso.validatePath(path.join(home, '.codebuddy', 'settings.json')).valid).toBe(true);
    }
  });
});
