import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EnhancedMemory } from '../../src/memory/enhanced-memory.js';
import { MemoryCandidateQueue } from '../../src/memory/memory-candidate-queue.js';
import { LocalUserModel } from '../../src/memory/user-model.js';

const posixUser = process.platform !== 'win32' && process.getuid?.() !== 0;

describe('memory stores on a damaged or unreadable disk', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stores-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('keeps a copy of a damaged long term file before writing over it', async () => {
    fs.writeFileSync(path.join(dir, 'summaries.json'), '[{"summary":"cut');
    const memory = new EnhancedMemory({ dataDir: dir, useSQLite: false, embeddingEnabled: false });
    await memory.store({ type: 'fact', content: 'new fact' });
    const copies = fs.readdirSync(dir).filter((name) => name.startsWith('summaries.json.corrupt-'));
    expect(copies.map((name) => fs.readFileSync(path.join(dir, name), 'utf8'))).toContain('[{"summary":"cut');
    memory.dispose();
    await memory.flush();
  });

  it.runIf(posixUser)('says that a store cannot be read instead of "not found"', async () => {
    const queue = new MemoryCandidateQueue(dir);
    const candidate = queue.propose({ key: 'editor', value: 'vim' }).candidate;
    const observation = new LocalUserModel(dir).observe({ kind: 'preference', content: 'tabs' }).observation;
    const files = ['memory-candidates.json', 'user-model.json'].map((name) => path.join(dir, '.codebuddy', name));
    for (const file of files) fs.chmodSync(file, 0o000);
    try {
      const unread = /cannot be read/i;
      await expect(new MemoryCandidateQueue(dir).accept(candidate.id, { reviewedBy: 'someone' })).rejects.toThrow(unread);
      expect(() => new MemoryCandidateQueue(dir).reject(candidate.id)).toThrow(unread);
      expect(() => new LocalUserModel(dir).accept(observation.id, { reviewedBy: 'someone' })).toThrow(unread);
      expect(() => new LocalUserModel(dir).discard(observation.id)).toThrow(unread);
    } finally {
      for (const file of files) fs.chmodSync(file, 0o600);
    }
  });
});
