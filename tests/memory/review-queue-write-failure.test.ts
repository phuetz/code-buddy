/** A decision that could not be written is reported, not announced as done. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MemoryCandidateQueue } from '../../src/memory/memory-candidate-queue.js';
import { LocalUserModel } from '../../src/memory/user-model.js';

describe.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('review stores on a read-only directory', () => {
  let root = '';
  const lock = (mode: number) => fs.chmodSync(path.join(root, '.codebuddy'), mode);
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'review-ro-')); });
  afterEach(() => { lock(0o700); fs.rmSync(root, { recursive: true, force: true }); });

  it('fails a rejection and keeps the candidate pending', () => {
    const queue = new MemoryCandidateQueue(root);
    const { candidate } = queue.propose({ key: 'style', value: 'two spaces' });
    lock(0o500);
    expect(() => queue.reject(candidate.id)).toThrow();
    expect(queue.get(candidate.id)?.status).toBe('pending');
  });

  it('fails a discard and keeps the observation', () => {
    const model = new LocalUserModel(root);
    const { observation } = model.observe({ kind: 'preference', content: 'prefers short answers' });
    lock(0o500);
    expect(() => model.discard(observation.id)).toThrow();
    expect(() => model.clear()).toThrow();
    expect(model.get(observation.id)?.status).toBe('pending');
  });
});
