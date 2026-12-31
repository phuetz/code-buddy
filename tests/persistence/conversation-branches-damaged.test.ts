import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ConversationBranchManager } from '../../src/persistence/conversation-branches.js';

describe('damaged conversation branch files', () => {
  let counter = 0;
  afterEach(() => vi.restoreAllMocks());

  function seed(content: string, name = 'main.json') {
    const session = `damaged-${process.pid}-${Date.now()}-${counter++}`;
    const dir = path.join(os.homedir(), '.codebuddy', 'branches', session);
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);
    writeFileSync(file, content);
    return { session, dir, file };
  }
  const copies = (dir: string, name = 'main.json') =>
    readdirSync(dir).filter((n) => n.startsWith(`${name}.unreadable-`));

  it('keeps the damaged main.json beside the new empty branch', () => {
    const content = '{"id":"main","messages":[{"role":"user","content":"keep me"';
    const { session, dir } = seed(content);
    const manager = new ConversationBranchManager(session);
    expect(manager.getMessages()).toEqual([]);
    expect(copies(dir)).toHaveLength(1);
    expect(readFileSync(path.join(dir, copies(dir)[0]!), 'utf8')).toBe(content);
  });

  it('keeps the damaged bytes even when a backup is restored over them', () => {
    const { session, dir, file } = seed('{broken');
    writeFileSync(`${file}.bak`, JSON.stringify({ id: 'main', name: 'Main', messages: [{ role: 'user', content: 'bak' }] }));
    const manager = new ConversationBranchManager(session);
    expect(manager.getMessages()).toHaveLength(1);
    expect(copies(dir)).toHaveLength(1);
    expect(readFileSync(path.join(dir, copies(dir)[0]!), 'utf8')).toBe('{broken');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'never replaces a main.json it could neither read nor copy',
    () => {
      const content = JSON.stringify({ id: 'main', name: 'Main', messages: [{ role: 'user', content: 'secret history' }] });
      const { session, file } = seed(content);
      chmodSync(file, 0o000);
      const manager = new ConversationBranchManager(session);
      manager.addMessage({ role: 'user', content: 'new' });
      chmodSync(file, 0o600);
      expect(readFileSync(file, 'utf8')).toBe(content);
    },
  );
});
