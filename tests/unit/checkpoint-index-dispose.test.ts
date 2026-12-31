import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCheckpointManager } from '../../src/undo/checkpoint-manager.js';
import { getCodeBuddyProfilePath } from '../../src/utils/codebuddy-home.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

const BURST = 20;
const ROUNDS = 5;
const SETTLE_MS = 800;

function indexPath(workspace: string): string {
  const hash = createHash('sha256').update(workspace).digest('hex').slice(0, 16);
  return getCodeBuddyProfilePath('checkpoints', hash, 'index.json');
}

describe('checkpoint index flush on dispose', () => {
  const workspaces: string[] = [];

  afterEach(async () => {
    await Promise.all(workspaces.splice(0).map(workspace => removeTestDir(workspace)));
  });

  it('keeps all 20 names when dispose runs between real creates', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const workspace = makeTmpDir(`checkpoint-burst-${round}-`);
      workspaces.push(workspace);
      writeFileSync(join(workspace, 'app.js'), 'const value = 1;\n');
      const names = Array.from({ length: BURST }, (_value, index) => `rafale-${index}`);

      for (const name of names) {
        const manager = createCheckpointManager(workspace, { autoCheckpoint: false });
        await manager.waitUntilReady();
        await manager.createCheckpoint({
          name,
          operation: 'manual',
          automatic: false,
          files: ['app.js'],
        });
        const timer = (manager as unknown as { autoCheckpointTimer: NodeJS.Timeout | null }).autoCheckpointTimer;
        expect(timer).toBeNull();
        manager.dispose();
      }

      await new Promise(resolve => setTimeout(resolve, SETTLE_MS));
      const stored = JSON.parse(readFileSync(indexPath(workspace), 'utf8')) as {
        checkpoints: Array<{ name: string }>;
      };
      expect(stored.checkpoints.map(checkpoint => checkpoint.name)).toEqual(names);
    }
  }, 120_000);
});
