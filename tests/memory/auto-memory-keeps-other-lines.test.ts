import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AutoMemoryManager } from '../../src/memory/auto-memory.js';

describe('auto-memory shares MEMORY.md with the consolidation', () => {
  let root = '';
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('rewrites its own entries and keeps every other line', () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-memory-'));
    const file = path.join(root, '.codebuddy', 'memory', 'MEMORY.md');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const foreign = ['# Consolidated', '', '- [preference] answer in French', 'free note'];
    fs.writeFileSync(file, [...foreign, '- **old**: keep [1] [user]', '- **gone**: x [2] [user]', ''].join('\n'));

    const manager = new AutoMemoryManager(root);
    manager.writeMemory('new', 'value', 'project');
    manager.deleteMemory('gone', 'project');

    const lines = fs.readFileSync(file, 'utf8').split('\n');
    expect(lines.slice(0, 5)).toEqual([...foreign, '- **old**: keep [1] [user]']);
    expect(lines.filter((line) => line.startsWith('- **new**: value '))).toHaveLength(1);
    expect(lines.some((line) => line.includes('**gone**'))).toBe(false);
  });
});
