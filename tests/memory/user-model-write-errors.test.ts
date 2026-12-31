import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LocalUserModel, runUserDialecticInference, runUserLocalInference } from '../../src/memory/user-model.js';

describe('an inference that cannot be saved says so', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'um-write-')); });
  afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });

  const fail = () => vi.spyOn(LocalUserModel.prototype, 'observe').mockImplementation(() => {
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  });
  const history = [{ type: 'user' as const, content: 'Pas de mocks, des tests réels.', timestamp: new Date() }];

  it('in local mode', () => {
    fail();
    expect(() => runUserLocalInference(history, dir)).toThrow('disk full');
  });

  it('with a model', async () => {
    fail();
    const client = { chat: async () => ({ choices: [{ message: { content: '[{"kind":"preference","content":"prefers French","confidence":0.9}]' } }] }) };
    await expect(runUserDialecticInference(history, dir, client as never)).rejects.toThrow('disk full');
  });
});
