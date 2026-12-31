import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MemoryCandidateQueue } from '../../src/memory/memory-candidate-queue.js';

const posixUser = process.platform !== 'win32' && process.getuid?.() !== 0;

describe.runIf(posixUser)('accepting while another save fails', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'candidates-')); });
  afterEach(() => { fs.chmodSync(path.join(dir, '.codebuddy'), 0o700); fs.rmSync(dir, { recursive: true, force: true }); });

  it('keeps every other candidate', async () => {
    const folder = path.join(dir, '.codebuddy');
    let queue!: MemoryCandidateQueue;
    const manager = {
      initialize: async () => {},
      remember: async () => {
        fs.chmodSync(folder, 0o500);
        expect(() => queue.propose({ key: 'third', value: 'three' })).toThrow();
        fs.chmodSync(folder, 0o700);
        return { status: 'stored', usage: undefined };
      },
    };
    queue = new MemoryCandidateQueue(dir, manager as never);
    const first = queue.propose({ key: 'first', value: 'one' }).candidate;
    queue.propose({ key: 'second', value: 'two' });

    const result = await queue.accept(first.id, { reviewedBy: 'someone' });

    expect(result.candidate.status).toBe('accepted');
    const saved = new MemoryCandidateQueue(dir).list();
    expect(saved.map((item) => [item.key, item.status]).sort()).toEqual([['first', 'accepted'], ['second', 'pending']]);
  });
});
