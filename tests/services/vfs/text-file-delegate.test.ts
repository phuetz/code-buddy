/**
 * UnifiedVfsRouter text file delegate: scoped to one async flow (an ACP turn
 * routing reads/writes to the editor), byte-identical disk behaviour outside.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { UnifiedVfsRouter } from '../../../src/services/vfs/unified-vfs-router.js';
import { getWorkspaceIsolation, resetWorkspaceIsolation } from '../../../src/workspace/workspace-isolation.js';
import { removeTestDir } from '../../helpers/tmp.js';

describe('UnifiedVfsRouter.withTextFileDelegate', () => {
  let dir: string;
  const vfs = UnifiedVfsRouter.Instance;

  beforeEach(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cb-vfs-delegate-')));
    resetWorkspaceIsolation();
    getWorkspaceIsolation({ workspaceRoot: dir });
  });

  afterEach(async () => {
    resetWorkspaceIsolation();
    await removeTestDir(dir);
  });

  it('reads and writes through the delegate inside the scope, and the disk outside', async () => {
    const file = path.join(dir, 'a.txt');
    fs.writeFileSync(file, 'disque');
    const writes: Array<[string, string]> = [];
    const delegate = {
      readTextFile: async (p: string) => `tampon:${path.basename(p)}`,
      writeTextFile: async (p: string, content: string) => {
        writes.push([p, content]);
      },
    };

    const inside = await vfs.withTextFileDelegate(delegate, async () => {
      const read = await vfs.readFile(file, 'utf-8');
      await vfs.writeFile(file, 'nouveau', 'utf-8');
      return read;
    });

    expect(inside).toBe('tampon:a.txt');
    expect(writes).toEqual([[file, 'nouveau']]);
    expect(fs.readFileSync(file, 'utf8')).toBe('disque');
    expect(await vfs.readFile(file, 'utf-8')).toBe('disque');
  });

  it('keeps the disk for a method the delegate does not provide and for non-utf-8 encodings', async () => {
    const file = path.join(dir, 'b.txt');
    fs.writeFileSync(file, 'disque');
    const reads: string[] = [];
    await vfs.withTextFileDelegate(
      {
        readTextFile: async (p) => {
          reads.push(p);
          return 'tampon';
        },
      },
      async () => {
        expect(await vfs.readFile(file, 'latin1')).toBe('disque');
        await vfs.writeFile(file, 'écrit sur disque', 'utf-8');
      }
    );
    expect(reads).toEqual([]);
    expect(fs.readFileSync(file, 'utf8')).toBe('écrit sur disque');
  });

  it('still refuses a credential file before any delegation', async () => {
    let delegated = false;
    const secret = path.join(dir, '.env');
    await vfs.withTextFileDelegate(
      {
        readTextFile: async () => {
          delegated = true;
          return 'SECRET=1';
        },
      },
      async () => {
        await expect(vfs.readFile(secret, 'utf-8')).rejects.toThrow();
      }
    );
    expect(delegated).toBe(false);
  });
});
