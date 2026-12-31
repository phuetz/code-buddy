import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { reviveMemory } from '../../src/memory/memory-reviver.js';
import { PersistentMemoryManager } from '../../src/memory/persistent-memory.js';

describe('promoted entries stay readable by the next session', () => {
  let dir: string;
  let global: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'revive-trip-'));
    global = path.join(dir, '.codebuddy', 'CODEBUDDY_MEMORY.md');
    const agent = path.join(dir, '.codebuddy', 'agent-memory', 'dev');
    fs.mkdirSync(agent, { recursive: true });
    fs.writeFileSync(path.join(agent, 'MEMORY.md'), [
      '## 2026-12-25 [backend]', 'Use pnpm.', '',
      '## build notes', '```', 'npm run build', '', '## Custom', '```', '',
      '## deploy', '```', 'npm run ship', '```', '',
    ].join('\r\n'));
  });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  const open = async () => {
    const manager = new PersistentMemoryManager({
      projectMemoryPath: global, userMemoryPath: path.join(dir, 'user.md'), autoCapture: false,
    });
    await manager.initialize();
    return manager;
  };
  const times = (needle: string) => fs.readFileSync(global, 'utf8').split(needle).length - 1;

  it('round-trips multi-line entries without repeating them', async () => {
    expect(reviveMemory({ workDir: dir }).promoted).toBe(3);
    expect(reviveMemory({ workDir: dir }).promoted).toBe(0);

    const manager = await open();
    await manager.remember('added', 'later', { scope: 'project', category: 'custom' });
    expect(reviveMemory({ workDir: dir }).promoted).toBe(0);
    const reopened = await open();

    await reopened.remember('again', 'still writable', { scope: 'project', category: 'custom' });
    for (const needle of ['Use pnpm.', 'npm run build', 'npm run ship']) expect(times(needle), needle).toBe(1);
  });
});
