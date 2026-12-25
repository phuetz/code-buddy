/**
 * `CheckpointManager` read every snapshot as UTF-8 and restored it into a
 * fresh temp file renamed over the target. A binary file came back with its
 * invalid bytes replaced by U+FFFD, and an executable script lost its mode
 * (0755 -> umask default). The diff-review rollback restores through it.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CheckpointManager } from '../../src/checkpoints/checkpoint-manager.js';

describe('checkpoint rewind restores bytes and mode', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'checkpoint-bytes-'));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('restores a binary file byte for byte', () => {
    const file = path.join(dir, 'logo.png');
    const original = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0x80, 0xc3, 0x28]);
    fs.writeFileSync(file, original);
    const manager = new CheckpointManager();
    const checkpoint = manager.checkpointBeforeEdit(file);
    fs.writeFileSync(file, Buffer.from('changed'));

    expect(manager.rewindTo(checkpoint.id).success).toBe(true);
    expect(fs.readFileSync(file).equals(original)).toBe(true);
  });

  it.skipIf(process.platform === 'win32')('keeps the executable mode of a restored script (POSIX mode bits)', () => {
    const file = path.join(dir, 'run.sh');
    fs.writeFileSync(file, '#!/bin/sh\necho v1\n');
    fs.chmodSync(file, 0o755);
    const manager = new CheckpointManager();
    const checkpoint = manager.checkpointBeforeEdit(file);
    fs.writeFileSync(file, '#!/bin/sh\necho v2\n');

    expect(manager.rewindTo(checkpoint.id).success).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toBe('#!/bin/sh\necho v1\n');
    expect(fs.statSync(file).mode & 0o777).toBe(0o755);
  });

  it('still restores text exactly (witness)', () => {
    const file = path.join(dir, 'a.txt');
    fs.writeFileSync(file, 'héllo\n');
    const manager = new CheckpointManager();
    const checkpoint = manager.checkpointBeforeEdit(file);
    fs.writeFileSync(file, 'x');
    manager.rewindTo(checkpoint.id);
    expect(fs.readFileSync(file, 'utf8')).toBe('héllo\n');
  });
});
