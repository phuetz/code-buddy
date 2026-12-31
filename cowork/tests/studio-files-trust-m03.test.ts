import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { IpcMain, IpcMainInvokeEvent } from 'electron';
import { registerStudioFilesIpc, STUDIO_FILE_CHANNELS } from '../src/main/studio/studio-files-ipc';

let base: string;
let root: string;
let outside: string;
beforeEach(() => {
  base = mkdtempSync(path.join(tmpdir(), 'm03-trust-'));
  root = path.join(base, 'project'); outside = path.join(base, 'outside');
  for (const dir of [root, outside]) { mkdirSync(dir); writeFileSync(path.join(dir, '..env.example'), 'original'); }
});
afterEach(() => rmSync(base, { force: true, recursive: true }));

function handlers(trust?: (root: string) => boolean) {
  const map = new Map<string, Parameters<IpcMain['handle']>[1]>();
  registerStudioFilesIpc({ handle: (channel, listener) => { map.set(channel, listener); } }, trust ? { isTrustedWorkspace: trust } : undefined);
  return async (channel: string, ...args: unknown[]) => map.get(channel)!({} as IpcMainInvokeEvent, ...args);
}

describe('M03 all six Studio file channels', () => {
  it.each(Object.entries(STUDIO_FILE_CHANNELS))('rejects %s with no policy and with an untrusted root', async (_name, channel) => {
    for (const invoke of [handlers(), handlers((candidate) => candidate === root)]) {
      const result = await invoke(channel, outside, '..env.example', 'changed');
      expect(result.ok).toBe(false);
      expect(result.error).toMatch(/trust|workspace/i);
      expect(readFileSync(path.join(outside, '..env.example'), 'utf8')).toBe('original');
    }
  });
  it('allows a complete file lifecycle in an approved root, including legitimate dot-dot names', async () => {
    const invoke = handlers((candidate) => candidate === root);
    expect((await invoke(STUDIO_FILE_CHANNELS.read, root, '..env.example')).data).toBe('original');
    expect((await invoke(STUDIO_FILE_CHANNELS.write, root, '..env.example', 'new')).ok).toBe(true);
    expect((await invoke(STUDIO_FILE_CHANNELS.tree, root)).data).toEqual([{ name: '..env.example', path: '..env.example', type: 'file' }]);
    expect((await invoke(STUDIO_FILE_CHANNELS.create, root, '..new')).ok).toBe(true);
    expect((await invoke(STUDIO_FILE_CHANNELS.rename, root, '..new', '..renamed')).ok).toBe(true);
    expect((await invoke(STUDIO_FILE_CHANNELS.delete, root, '..renamed')).ok).toBe(true);
    expect(existsSync(path.join(root, '..renamed'))).toBe(false);
  });
  it('canonicalizes roots before checking trust and rejects a link out of an approved project', async () => {
    symlinkSync(outside, path.join(root, 'link'), 'dir');
    const invoke = handlers((candidate) => candidate === root);
    expect((await invoke(STUDIO_FILE_CHANNELS.read, path.join(root, 'link'), '..env.example')).ok).toBe(false);
    expect((await invoke(STUDIO_FILE_CHANNELS.write, root, 'link/stolen', 'no')).ok).toBe(false);
    expect(existsSync(path.join(outside, 'stolen'))).toBe(false);
  });
});
