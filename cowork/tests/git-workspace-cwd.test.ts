/**
 * Défaut 11 — git.status et git.worktreeAdd restent dans le workspace ouvert.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const bridge = vi.hoisted(() => ({
  getStatus: vi.fn(() => ({ isRepo: true, branch: 'main', files: [] })),
  addWorktree: vi.fn(() => ({ success: true, path: 'created' })),
}));

vi.mock('../src/main/git/git-bridge', () => ({
  getGitBridge: () => bridge,
}));

vi.mock('../src/main/utils/logger', () => ({
  log: () => {},
  logWarn: () => {},
  logError: () => {},
}));

import { ipcMain } from 'electron';
import { registerGitIpcHandlers } from '../src/main/ipc/git-ipc';

const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>();
const dirs: string[] = [];

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  bridge.getStatus.mockClear();
  bridge.addWorktree.mockClear();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function install(): void {
  handlers.clear();
  ipcMain.handle = ((channel: string, fn: (...args: unknown[]) => Promise<unknown>) => {
    handlers.set(channel, fn);
  }) as typeof ipcMain.handle;
}

describe('git IPC workspace containment', () => {
  it('refuse un cwd et une cible hors du workspace ouvert', async () => {
    const workspace = tempDir('cowork-git-ws-');
    const outside = tempDir('cowork-git-out-');
    install();
    registerGitIpcHandlers(() => workspace);

    const status = (await handlers.get('git.status')?.({}, outside)) as { error?: string; isRepo?: boolean };
    expect(bridge.getStatus).not.toHaveBeenCalled();
    expect(status.isRepo).not.toBe(true);

    const added = (await handlers.get('git.worktreeAdd')?.({}, workspace, join(outside, 'wt'))) as {
      success?: boolean;
    };
    expect(added.success).toBe(false);
    expect(bridge.addWorktree).not.toHaveBeenCalled();
  });

  it('ramène un cwd vide à la racine du workspace', async () => {
    const workspace = tempDir('cowork-git-empty-');
    install();
    registerGitIpcHandlers(() => workspace);

    await handlers.get('git.status')?.({}, '');

    expect(bridge.getStatus).toHaveBeenCalledTimes(1);
    expect(bridge.getStatus.mock.calls[0]?.[0]).toBe(workspace);
  });

  it('accepte un cwd situé dans le workspace', async () => {
    const workspace = tempDir('cowork-git-in-');
    install();
    registerGitIpcHandlers(() => workspace);

    await handlers.get('git.status')?.({}, workspace);

    expect(bridge.getStatus).toHaveBeenCalledTimes(1);
    const cwd = bridge.getStatus.mock.calls[0]?.[0] as string;
    expect(cwd === workspace || cwd.startsWith(workspace)).toBe(true);
  });
});
