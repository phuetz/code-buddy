import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCheckpointManager } from '../../src/undo/checkpoint-manager.js';
import { getCodeBuddyProfilePath } from '../../src/utils/codebuddy-home.js';
import { logger } from '../../src/utils/logger.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

describe('unreadable checkpoint index', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(dirs.splice(0).map((dir) => removeTestDir(dir)));
  });

  function seed(content: string) {
    const workspace = makeTmpDir('checkpoint-index-');
    dirs.push(workspace);
    const hash = createHash('sha256').update(workspace).digest('hex').slice(0, 16);
    const dir = getCodeBuddyProfilePath('checkpoints', hash);
    mkdirSync(dir, { recursive: true });
    const index = path.join(dir, 'index.json');
    writeFileSync(index, content);
    return { workspace, dir, index };
  }

  const copies = (dir: string) => readdirSync(dir).filter((n) => n.startsWith('index.json.unreadable-'));

  for (const [label, content] of [
    ['truncated JSON', '{"checkpoints":[{"id":"abc"'],
    ['an empty file', ''],
    ['a wrong shape', '{"checkpoints":{"id":"abc"}}'],
  ] as const) {
    it(`keeps a copy of ${label} before writing, and warns once`, async () => {
      const { workspace, dir } = seed(content);
      const warn = vi.spyOn(logger, 'warn');
      const manager = createCheckpointManager(workspace, { autoCheckpoint: false });
      await manager.waitUntilReady();
      manager.dispose();
      expect(copies(dir)).toHaveLength(1);
      expect(readFileSync(path.join(dir, copies(dir)[0]!), 'utf8')).toBe(content);
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('index'))).toHaveLength(1);
    });
  }

  it('leaves a damaged index alone when disposed before loading ends', () => {
    const { workspace, index } = seed('{broken');
    createCheckpointManager(workspace, { autoCheckpoint: false }).dispose();
    expect(readFileSync(index, 'utf8')).toBe('{broken');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'never replaces an index it could neither read nor copy',
    async () => {
      const { workspace, dir, index } = seed('{"checkpoints":[]} ');
      writeFileSync(path.join(workspace, 'a.txt'), 'a');
      chmodSync(index, 0o000);
      const manager = createCheckpointManager(workspace, { autoCheckpoint: false });
      await manager.waitUntilReady();
      await manager.createCheckpoint({ operation: 'manual', files: ['a.txt'] });
      manager.dispose();
      chmodSync(index, 0o600);
      expect(readFileSync(index, 'utf8')).toBe('{"checkpoints":[]} ');
      expect(copies(dir)).toHaveLength(0);
    },
  );
});
