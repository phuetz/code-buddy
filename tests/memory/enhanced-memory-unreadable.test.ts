import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EnhancedMemory } from '../../src/memory/enhanced-memory.js';

const posixUser = process.platform !== 'win32' && process.getuid?.() !== 0;

describe.runIf(posixUser)('long term memory with a file it could not read', () => {
  let dir: string;
  let index: string;
  const open = async (useSQLite = false) => {
    const memory = new EnhancedMemory({ dataDir: dir, useSQLite, embeddingEnabled: false });
    await memory.whenReady();
    return memory;
  };
  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'em-unread-'));
    index = path.join(dir, 'memory-index.json');
    const first = await open();
    await first.store({ type: 'fact', content: 'kept fact', importance: 0.9 });
    await first.flush();
    first.dispose();
    await first.flush();
    fs.chmodSync(path.join(dir, 'summaries.json'), 0o000);
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('still answers reads', async () => {
    const memory = await open();
    expect((await memory.recall({ query: 'kept' })).map((entry) => entry.content)).toEqual(['kept fact']);
    expect(await memory.recall({ query: 'nothing at all like this', limit: 1 })).toBeDefined();
    await expect(memory.buildContext({ query: 'kept' })).resolves.toContain('kept fact');
    memory.dispose();
  });

  it('changes nothing when it refuses to write', async () => {
    const memory = await open();
    const [kept] = await memory.recall({ query: 'kept' });
    const before = fs.readFileSync(index, 'utf8');
    const refused = /could not be read/;
    await expect(memory.store({ type: 'fact', content: 'new fact' })).rejects.toThrow(refused);
    await expect(memory.forget(kept!.id)).rejects.toThrow(refused);
    await expect(memory.clear()).rejects.toThrow(refused);
    await expect(memory.updateUserProfile({ name: 'someone' })).rejects.toThrow(refused);
    await expect(memory.setProjectContext('/somewhere/else')).rejects.toThrow(refused);
    expect((await memory.recall({})).map((entry) => entry.content)).toEqual(['kept fact']);
    expect(memory.getUserProfile()).toBeNull();
    expect(memory.getProjectMemory()).toBeNull();
    expect(fs.readdirSync(path.join(dir, 'projects'))).toEqual([]);
    expect(fs.readFileSync(index, 'utf8')).toBe(before);
    memory.dispose();
  });

  it('writes again once the file can be read, without losing what it held', async () => {
    fs.chmodSync(path.join(dir, 'summaries.json'), 0o600);
    fs.writeFileSync(path.join(dir, 'summaries.json'), '[{"id":"s","sessionId":"old","summary":"held","topics":[],"messageCount":1}]');
    fs.chmodSync(path.join(dir, 'summaries.json'), 0o000);
    const memory = await open();
    fs.chmodSync(path.join(dir, 'summaries.json'), 0o600);
    await memory.store({ type: 'fact', content: 'new fact' });
    expect(fs.readFileSync(path.join(dir, 'summaries.json'), 'utf8')).toContain('held');
    expect(fs.readFileSync(index, 'utf8')).toContain('new fact');
    memory.dispose();
  });
});
