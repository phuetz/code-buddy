import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AutoMemoryManager } from '../../src/memory/auto-memory.js';
import { EnhancedMemory } from '../../src/memory/enhanced-memory.js';
import { MemoryCandidateQueue } from '../../src/memory/memory-candidate-queue.js';
import { LocalUserModel } from '../../src/memory/user-model.js';

// Permissions do not stop root or Windows from reading.
const posixUser = process.platform !== 'win32' && process.getuid?.() !== 0;

describe('a failed read or write leaves the store as it was', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const locked = (file: string, action: () => void) => {
    fs.chmodSync(file, 0o000);
    try { action(); } finally { fs.chmodSync(file, 0o600); }
  };

  it.runIf(posixUser)('keeps the user model it could not read', () => {
    new LocalUserModel(dir).observe({ kind: 'preference', content: 'prefers short answers' });
    const file = path.join(dir, '.codebuddy', 'user-model.json');
    const before = fs.readFileSync(file, 'utf8');
    const model = new LocalUserModel(dir);
    locked(file, () => {
      expect(() => model.observe({ kind: 'preference', content: 'uses tabs' })).toThrow();
    });
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    model.observe({ kind: 'preference', content: 'uses tabs' });
    expect(model.list()).toHaveLength(2);
  });

  it('keeps a copy of a damaged user model', () => {
    const folder = path.join(dir, '.codebuddy');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, 'user-model.json'), '{ damaged');
    new LocalUserModel(dir).observe({ kind: 'preference', content: 'uses tabs' });
    const copies = fs.readdirSync(folder).filter((name) => name.includes('corrupt'));
    expect(copies.map((name) => fs.readFileSync(path.join(folder, name), 'utf8'))).toContain('{ damaged');
  });

  it.runIf(posixUser)('keeps the candidate queue it could not read', () => {
    new MemoryCandidateQueue(dir).propose({ key: 'editor', value: 'uses vim' });
    const file = path.join(dir, '.codebuddy', 'memory-candidates.json');
    const before = fs.readFileSync(file, 'utf8');
    const queue = new MemoryCandidateQueue(dir);
    locked(file, () => {
      expect(() => queue.propose({ key: 'shell', value: 'uses bash' })).toThrow();
    });
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });

  it('does not bring back an entry another writer removed', () => {
    const manager = new AutoMemoryManager(dir);
    manager.writeMemory('first', 'one');
    const file = path.join(dir, '.codebuddy', 'memory', 'MEMORY.md');
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace(/^- \*\*first\*\*.*\n/m, ''));
    manager.writeMemory('second', 'two');
    expect(fs.readFileSync(file, 'utf8')).not.toContain('**first**');
    expect(fs.readFileSync(file, 'utf8')).toContain('**second**');
  });

  it.runIf(posixUser)('forgets nothing and adds nothing when the file cannot be read', () => {
    const manager = new AutoMemoryManager(dir);
    manager.writeMemory('kept', 'one');
    const file = path.join(dir, '.codebuddy', 'memory', 'MEMORY.md');
    locked(file, () => {
      expect(() => manager.deleteMemory('kept', 'project')).toThrow();
      expect(() => manager.writeMemory('lost', 'two')).toThrow();
    });
    expect(manager.listMemories('project').map((entry) => entry.key)).toEqual(['kept']);
    expect(manager.deleteMemory('kept', 'project')).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).not.toContain('**kept**');
  });

  it.runIf(posixUser)('does not write over long term memory it could not read', async () => {
    const index = path.join(dir, 'memory-index.json');
    fs.writeFileSync(index, '[{"id":"old","type":"fact","content":"old","tags":[],"importance":1}]');
    const before = fs.readFileSync(index, 'utf8');
    fs.chmodSync(index, 0o000);
    const memory = new EnhancedMemory({ dataDir: dir, useSQLite: false, embeddingEnabled: false });
    await memory.whenReady();
    await expect(memory.store({ type: 'fact', content: 'new fact' })).rejects.toThrow(/could not be read/);
    fs.chmodSync(index, 0o600);
    expect(fs.readFileSync(index, 'utf8')).toBe(before);
    memory.dispose();
  });
});
