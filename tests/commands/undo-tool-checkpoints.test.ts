/**
 * File-editing tools checkpoint into the in-process CheckpointManager
 * (`getCheckpointManager()`), but `/undo` only read the persistent manager,
 * which nothing feeds: after any edit it answered "No checkpoints available
 * to undo" and the file stayed modified. Undoing also kept the restored
 * checkpoint, so a second `/undo` could never go one step further back.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getCheckpointManager, resetCheckpointManager } from '../../src/checkpoints/checkpoint-manager.js';
import { handleUndo } from '../../src/commands/handlers/extra-handlers.js';

describe('/undo reverts the edits made by tools', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'undo-tool-'));
    resetCheckpointManager();
  });
  afterEach(() => {
    resetCheckpointManager();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('restores the file a tool edited, then goes one step further back', async () => {
    const file = path.join(dir, 'a.txt');
    fs.writeFileSync(file, 'v1');
    getCheckpointManager().checkpointBeforeEdit(file); // as tool-handler does
    fs.writeFileSync(file, 'v2');
    getCheckpointManager().checkpointBeforeEdit(file);
    fs.writeFileSync(file, 'v3');

    const first = await handleUndo([]);
    expect(first.failed).toBeUndefined();
    expect(fs.readFileSync(file, 'utf8')).toBe('v2');

    await handleUndo([]);
    expect(fs.readFileSync(file, 'utf8')).toBe('v1');
  });
});
