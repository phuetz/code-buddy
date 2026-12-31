import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { TrustFolderManager } from '../../src/security/trust-folders.js';

describe.runIf(process.platform === 'linux')('a system folder under another name', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trust-link-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('is still never to be trusted', () => {
    const link = path.join(dir, 'config');
    fs.symlinkSync('/etc', link);
    const manager = new TrustFolderManager();
    expect(manager.isBlocked(link)).toBe(true);
    expect(manager.isBlocked(dir)).toBe(false);
  });
});
