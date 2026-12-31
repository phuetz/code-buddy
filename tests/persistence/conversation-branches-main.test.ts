import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import fs from 'fs-extra';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConversationBranchManager } from '../../src/persistence/conversation-branches.js';
import { logger } from '../../src/utils/logger.js';

describe('main conversation branch on disk', () => {
  let root = '';
  let folder = '';
  const main = (id: string) => JSON.stringify({
    id, name: 'kept', messages: [{ role: 'user', content: 'hello' }],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  });
  beforeEach(async () => {
    root = await fsp.mkdtemp(path.join(os.tmpdir(), 'branches-main-'));
    vi.stubEnv('HOME', root);
    vi.stubEnv('USERPROFILE', root);
    folder = path.join(root, '.codebuddy', 'branches', 'default');
    await fsp.mkdir(folder, { recursive: true });
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await fsp.rm(root, { recursive: true, force: true });
  });

  it('reads a healthy main.json when the folder cannot be listed', async () => {
    const content = main('main');
    await fsp.writeFile(path.join(folder, 'main.json'), content);
    vi.spyOn(fs, 'readdirSync').mockImplementation(() => { throw new Error('EIO'); });
    new ConversationBranchManager();
    expect(await fsp.readFile(path.join(folder, 'main.json'), 'utf8')).toBe(content);
  });

  it('says so when a main.json of another identity is replaced', async () => {
    const content = main('other');
    await fsp.writeFile(path.join(folder, 'main.json'), content);
    const warn = vi.spyOn(logger, 'warn');
    new ConversationBranchManager();
    const copy = (await fsp.readdir(folder)).find((name) => name.startsWith('main.json.unreadable-'));
    expect(await fsp.readFile(path.join(folder, copy!), 'utf8')).toBe(content);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(copy!));
  });
});
