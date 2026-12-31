import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCheckpointManager } from '../../src/undo/checkpoint-manager.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

describe('default checkpoint exclusions below the root', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => removeTestDir(dir)));
  });

  async function snapshot(files: string[], excludePatterns?: string[]) {
    const workspace = makeTmpDir('checkpoint-nested-');
    dirs.push(workspace);
    for (const file of files) {
      mkdirSync(path.dirname(path.join(workspace, file)), { recursive: true });
      writeFileSync(path.join(workspace, file), 'x');
    }
    const manager = createCheckpointManager(workspace, {
      autoCheckpoint: false,
      ...(excludePatterns ? { excludePatterns } : {}),
    });
    await manager.waitUntilReady();
    const checkpoint = await manager.createCheckpoint({ operation: 'manual' });
    return checkpoint.files.map((f) => f.relativePath.replace(/\\/g, '/')).sort();
  }

  it('copies no environment file, log or dependency at any depth', async () => {
    expect(await snapshot([
      '.env', 'app/.env', 'app/deep/.env.local', 'run.log', 'app/run.log',
      'node_modules/a.js', 'app/node_modules/b.js', 'app/src/renv.ts', 'app/catalog',
    ])).toEqual(['app/catalog', 'app/src/renv.ts']);
  });

  it('reads the dot of a written pattern as a dot, anchored as before', async () => {
    expect(await snapshot(['a.tmp', 'atmp', 'sub/b.tmp'], ['*.tmp'])).toEqual(['atmp', 'sub/b.tmp']);
  });
});
