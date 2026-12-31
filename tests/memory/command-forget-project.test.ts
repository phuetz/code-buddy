import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { EnhancedMemory } from '../../src/memory/enhanced-memory.js';
import { getMemoryManager, resetMemoryManagerForTests } from '../../src/memory/persistent-memory.js';

const holder = vi.hoisted(() => ({ enhanced: undefined as unknown }));
vi.mock('../../src/memory/index.js', async () => {
  const real = await import('../../src/memory/persistent-memory.js');
  return { getMemoryManager: real.getMemoryManager, getEnhancedMemory: () => holder.enhanced };
});
vi.mock('../../src/memory/facts-memory.js', () => ({
  FactsMemoryService: class { async isAvailable() { return false; } },
}));
import { handleMemory, handleRemember } from '../../src/commands/handlers/memory-handlers.js';

let root: string;
let enhanced: EnhancedMemory;
let a: string;
let b: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(tmpdir(), 'forget-project-'));
  a = path.join(root, 'a'); b = path.join(root, 'b');
  fs.mkdirSync(a); fs.mkdirSync(b);
  enhanced = new EnhancedMemory({ dataDir: path.join(root, 'semantic'), useSQLite: false, embeddingEnabled: false });
  enhanced.setEmbeddingProvider({ embed: async () => ({ embedding: Float32Array.from([1, 0]) }) });
  holder.enhanced = enhanced;
  for (const cwd of [a, b]) getMemoryManager({ userMemoryPath: path.join(root, 'user.md') }, undefined, cwd);
});
afterEach(async () => {
  enhanced.dispose(); await enhanced.flush();
  resetMemoryManagerForTests();
  fs.rmSync(root, { recursive: true, force: true });
});
const command = async (cwd: string, ...args: string[]) => (await handleMemory(args, { cwd })).entry?.content ?? '';

describe('memory command exact project isolation', () => {
  it('remembers, forgets one key, recalls it empty and keeps a neighbouring key', async () => {
    await command(a, 'remember', 'cle-alpha', 'valeur-alpha');
    await command(a, 'remember', 'cle-beta', 'valeur-beta');
    expect(await command(a, 'forget', 'cle-alpha')).toContain('Forgot');
    expect(await command(a, 'recall', 'cle-alpha')).toBe('No matching memories found.');
    expect(await command(a, 'recall', 'cle-beta')).toContain('valeur-beta');
    expect(await command(a, 'find', 'cle-alpha')).toContain('valeur-beta');
  });
  it('preserves a different project and reports unidentifiable legacy entries', async () => {
    await command(a, 'remember', 'same', 'value-a');
    await command(b, 'remember', 'same', 'value-b');
    await enhanced.store({ type: 'fact', content: 'same: legacy', tags: ['same', 'project'] });
    const output = await command(a, 'forget', 'same');
    expect(output).toContain('1 entrées anciennes sans projet conservées');
    const recallB = await command(b, 'recall', 'same');
    expect(recallB).toContain('value-b');
    expect(recallB).not.toContain('value-a');
    expect(recallB).not.toContain('legacy');
    const all = await enhanced.recall({ limit: 100 });
    expect(all.map(m => m.content)).toEqual(expect.arrayContaining(['same: value-b', 'same: legacy']));
    expect(all.map(m => m.content)).not.toContain('same: value-a');
  });
  it('keeps user memories shared across projects and scopes deletion correctly', async () => {
    await handleRemember(['shared', 'global', 'user'], { cwd: a });
    await command(a, 'remember', 'shared', 'local');
    expect(await command(b, 'recall', 'shared')).toContain('global');
    expect(await command(a, 'forget', 'shared', 'invalid')).toContain('Usage:');
    await command(a, 'forget', 'shared', 'project');
    expect(await command(b, 'recall', 'shared')).toContain('global');
    await command(b, 'forget', 'shared', 'user');
    expect(await command(b, 'recall', 'shared')).toBe('No matching memories found.');
  });

  it('recalls an exact key in the requested scope without semantic neighbours', async () => {
    await command(a, 'remember', 'shared', 'local');
    await command(a, 'remember', 'shared', 'global', 'user');
    await command(a, 'remember', 'neighbour', 'other');
    const project = await command(a, 'recall', 'shared', 'project');
    expect(project).toContain('local');
    expect(project).not.toContain('global');
    expect(project).not.toContain('other');
    const user = await command(a, 'recall', 'shared', 'user');
    expect(user).toContain('global');
    expect(user).not.toContain('local');
    expect(await command(a, 'recall', 'missing', 'project')).toBe('No matching memories found.');
    expect(await command(a, 'recall', 'shared', 'invalid')).toContain('Usage:');
  });

  it('keeps only the newest semantic value after repeated remember and replace', async () => {
    await command(a, 'remember', 'unique', 'first');
    await command(a, 'remember', 'unique', 'second');
    let result = await command(a, 'recall', 'unique');
    expect(result).not.toContain('first');
    expect(result.match(/unique: second/g)).toHaveLength(2);
    await command(a, 'replace', 'unique', 'third');
    result = await command(a, 'recall', 'unique');
    expect(result).not.toContain('second');
    expect(result.match(/unique: third/g)).toHaveLength(2);
    await handleRemember(['unique', 'fourth'], { cwd: a });
    result = await command(a, 'recall', 'unique');
    expect(result).not.toContain('third');
    expect(result.match(/unique: fourth/g)).toHaveLength(2);
  });

  it('another in-process manager refreshes user memory after deletion', async () => {
    await command(a, 'remember', 'stale-user', 'old-value', 'user');
    await command(b, 'recall', 'stale-user');
    await command(b, 'forget', 'stale-user', 'user');
    expect(await command(a, 'recall', 'stale-user')).toBe('No matching memories found.');
    await getMemoryManager(undefined, undefined, a).flushAccessMetadata();
    resetMemoryManagerForTests();
    getMemoryManager({ userMemoryPath: path.join(root, 'user.md') }, undefined, b);
    expect(await command(b, 'recall', 'stale-user')).toBe('No matching memories found.');
  });

  it('refreshes a concurrent user update without losing it to stale access metadata', async () => {
    await command(a, 'remember', 'shared-update', 'old', 'user');
    await command(b, 'recall', 'shared-update');
    await command(b, 'remember', 'shared-update', 'new', 'user');
    expect(await command(a, 'recall', 'shared-update')).toContain('new');
    await getMemoryManager(undefined, undefined, a).flushAccessMetadata();
    resetMemoryManagerForTests();
    getMemoryManager({ userMemoryPath: path.join(root, 'user.md') }, undefined, b);
    expect(await command(b, 'recall', 'shared-update')).toContain('new');
  });

});
