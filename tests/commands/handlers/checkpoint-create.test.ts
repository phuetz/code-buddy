import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { builtinCommands } from '../../../src/commands/slash/builtin-commands.js';
import {
  handleDiffCheckpoints,
  handleListCheckpoints,
  handleRestoreCheckpoint,
} from '../../../src/commands/handlers/missing-handlers.js';
import { CheckpointManager } from '../../../src/undo/checkpoint-manager.js';
import { makeTmpDir, removeTestDir } from '../../helpers/tmp.js';

describe('persisted checkpoint commands', () => {
  let workspace: string;
  let dispose: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    workspace = makeTmpDir('checkpoint-command-');
    writeFileSync(join(workspace, 'app.js'), 'const value = 1;\n');
    vi.spyOn(process, 'cwd').mockReturnValue(workspace);
    // Keep disk I/O real while detecting timers owned by these short commands.
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    dispose = vi.spyOn(CheckpointManager.prototype, 'dispose');
  });

  afterEach(async () => {
    // Also release real instances when testing the old, leaking implementation.
    for (const manager of new Set(dispose.mock.instances)) {
      (manager as CheckpointManager).dispose();
    }
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    await removeTestDir(workspace);
  });

  it('creates a snapshot and lists it from a new manager loaded from disk', async () => {
    expect(builtinCommands.find(command => command.name === 'checkpoint')?.prompt).toBe('__LIST_CHECKPOINTS__');
    const created = await handleListCheckpoints(['create', 'recette-defauts']);
    expect(created.entry?.content).toContain('Checkpoint created: recette-defauts');
    expect(created.entry?.content).toContain('Files: 1');

    const listed = await handleListCheckpoints([]);
    expect(listed.entry?.content).toContain('Total: 1');
    expect(listed.entry?.content).toContain('recette-defauts (manual)');
    expect(listed.entry?.content).not.toContain('No checkpoints found');
    expect(dispose).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('compares and restores persisted snapshots through separate managers', async () => {
    await handleListCheckpoints(['create', 'premier']);
    writeFileSync(join(workspace, 'app.js'), 'const value = 2;\n');
    await handleListCheckpoints(['create', 'second']);

    const diff = await handleDiffCheckpoints([]);
    expect(diff.entry?.content).toContain('Checkpoint Diff');
    expect(diff.entry?.content).toContain('app.js');
    const restored = await handleRestoreCheckpoint(['2']);
    expect(restored.entry?.content).toContain('Checkpoint: premier');
    expect(readFileSync(join(workspace, 'app.js'), 'utf8')).toBe('const value = 1;\n');
    expect(dispose).toHaveBeenCalledTimes(4);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['list', () => handleListCheckpoints([])],
    ['missing name', () => handleListCheckpoints(['create'])],
    ['diff', () => handleDiffCheckpoints([])],
    ['restore', () => handleRestoreCheckpoint([])],
  ])('releases the manager after the %s early return', async (_name, command) => {
    await command();
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('releases the manager when snapshot creation fails', async () => {
    vi.spyOn(CheckpointManager.prototype, 'createCheckpoint').mockRejectedValue(new Error('disk full'));
    const result = await handleListCheckpoints(['create', 'impossible']);
    expect(result.entry?.content).toContain('Failed to create checkpoint: disk full');
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});
