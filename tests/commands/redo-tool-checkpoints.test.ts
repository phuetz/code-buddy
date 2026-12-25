import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getCheckpointManager, resetCheckpointManager } from '../../src/checkpoints/checkpoint-manager.js';
import { handleUndo } from '../../src/commands/handlers/extra-handlers.js';
import { handleRedo } from '../../src/commands/handlers/slash-session-handlers.js';

describe('/redo restores tool edits undone by /undo', () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'redo-tool-'));
    resetCheckpointManager();
  });
  afterEach(() => {
    resetCheckpointManager();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  it('replays two edits in order and permits undoing again', async () => {
    const file = path.join(dir, 'a.txt');
    fs.writeFileSync(file, 'v1');
    getCheckpointManager().checkpointBeforeEdit(file);
    fs.writeFileSync(file, 'v2');
    getCheckpointManager().checkpointBeforeEdit(file);
    fs.writeFileSync(file, 'v3');
    await handleUndo([]);
    await handleUndo([]);
    expect(fs.readFileSync(file, 'utf8')).toBe('v1');
    const redo = await handleRedo([]);
    expect(redo.entry?.content).toContain('Redo successful');
    expect(fs.readFileSync(file, 'utf8')).toBe('v2');
    await handleRedo([]);
    expect(fs.readFileSync(file, 'utf8')).toBe('v3');
    await handleUndo([]);
    expect(fs.readFileSync(file, 'utf8')).toBe('v2');
  });
  it('restores a newly created binary file including its mode', async () => {
    const file = path.join(dir, 'new.bin');
    const bytes = Buffer.from([0, 255, 128, 13]);
    getCheckpointManager().checkpointBeforeCreate(file);
    fs.writeFileSync(file, bytes, { mode: 0o700 });
    await handleUndo([]);
    expect(fs.existsSync(file)).toBe(false);
    await handleRedo([]);
    expect(fs.readFileSync(file)).toEqual(bytes);
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o700);
  });
  it('invalidates redo when a new tool edit creates a branch', async () => {
    const file = path.join(dir, 'a.txt');
    fs.writeFileSync(file, 'before');
    getCheckpointManager().checkpointBeforeEdit(file);
    fs.writeFileSync(file, 'after');
    await handleUndo([]);
    getCheckpointManager().checkpointBeforeEdit(file);
    fs.writeFileSync(file, 'branch');
    const redo = await handleRedo([]);
    expect(redo.entry?.content).toContain('Nothing to redo');
    expect(fs.readFileSync(file, 'utf8')).toBe('branch');
  });
});
