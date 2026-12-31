import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { initializeDatabase, resetDatabaseManager } from '../../src/database/database-manager.js';
import { resetMemoryRepository } from '../../src/database/repositories/memory-repository.js';
import { EnhancedMemory } from '../../src/memory/enhanced-memory.js';

describe('EnhancedMemory.clear with a real SQLite store', () => {
  let root = '';
  afterEach(() => {
    resetMemoryRepository();
    resetDatabaseManager();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('does not bring cleared memories back at the next start', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'clear-sqlite-'));
    resetMemoryRepository();
    resetDatabaseManager();
    await initializeDatabase({ dbPath: path.join(root, 'memory.db') });
    const config = { dataDir: root, embeddingEnabled: false };
    const first = new EnhancedMemory(config);
    await first.store({ type: 'fact', content: 'to be forgotten' });
    await first.clear();
    first.dispose();
    await first.flush?.();

    const second = new EnhancedMemory(config);
    await second.store({ type: 'fact', content: 'kept' });
    const contents = (await second.recall({ limit: 10 })).map((memory) => memory.content);
    second.dispose();
    await second.flush?.();
    expect(contents).toEqual(['kept']);
  });
});
