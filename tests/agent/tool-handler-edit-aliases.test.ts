/** Every accepted path alias must get the /undo snapshot and the edit hooks. */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolHandler } from '../../src/agent/tool-handler.js';
import { CheckpointManager } from '../../src/checkpoints/checkpoint-manager.js';
import { getFormalToolRegistry } from '../../src/tools/registry/index.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { removeTmpDirAsync, repoScratchRoot } from '../helpers/tmp.js';

describe('file-writing calls with an alias path', () => {
  let dir: string;
  beforeEach(() => {
    // Writes are confined to the workspace, so the fixture lives in the repository.
    dir = fs.mkdtempSync(path.join(repoScratchRoot(process.cwd()), 'edit-alias-'));
    (ConfirmationService as unknown as { instance?: ConfirmationService }).instance = undefined;
    // Answer yes for the user: the gate itself is covered elsewhere.
    vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({ confirmed: true });
  });
  afterEach(async () => {
    (ConfirmationService as unknown as { instance?: ConfirmationService }).instance = undefined;
    await removeTmpDirAsync(dir);
  });

  function setup() {
    const checkpointManager = {
      checkpointBeforeCreate: vi.fn(() => ({ id: 'cp' })),
      checkpointBeforeEdit: vi.fn(() => ({ id: 'cp' })),
      recordAfterEdit: vi.fn(),
      discardCheckpointIfUnchanged: vi.fn(),
    };
    const executeHooks = vi.fn().mockResolvedValue([]);
    const handler = new ToolHandler({
      checkpointManager: checkpointManager as never,
      hooksManager: { executeHooks } as never,
      marketplace: { executeTool: vi.fn() } as never,
      repairCoordinator: { isRepairEnabled: vi.fn(() => false) } as never,
    });
    handler.setWorkingDirectory(dir);
    const failHook = (failing: string) => executeHooks.mockImplementation(async (name: string) => {
      if (name === failing) throw new Error('hook en panne');
      return [];
    });
    return { handler, checkpointManager, failHook, hooks: () => executeHooks.mock.calls.map(([name]) => name) };
  }
  const call = (name: string, args: Record<string, unknown>) =>
    ({ id: `alias-${name}`, type: 'function' as const, function: { name, arguments: JSON.stringify(args) } });

  it.each(['path', 'file_path', 'target_file', 'file'])('create_file with %s', async (alias) => {
    const { handler, checkpointManager, hooks } = setup();
    const file = path.join(dir, 'a.txt');
    const result = await handler.executeTool(call('create_file', { [alias]: file, content: 'x' }));
    expect(result.success, result.error).toBe(true);
    expect(checkpointManager.checkpointBeforeCreate).toHaveBeenCalledWith(file);
    expect(hooks()).toEqual(expect.arrayContaining(['pre-edit', 'post-edit']));
  });

  it('str_replace_editor with target_file', async () => {
    const { handler, checkpointManager } = setup();
    const file = path.join(dir, 'b.txt');
    fs.writeFileSync(file, 'avant\n');
    await handler.executeTool(call('str_replace_editor', { target_file: file, old_str: 'avant', new_str: 'après' }));
    expect(checkpointManager.checkpointBeforeEdit).toHaveBeenCalledWith(file);
  });

  it('generate_document on the streaming path', async () => {
    const { handler, checkpointManager, hooks } = setup();
    const outputPath = path.join(dir, 'r.docx');
    const stream = handler.executeToolStreaming(call('generate_document', { type: 'docx', title: 'T', content: 'Bonjour', outputPath }));
    let step = await stream.next();
    while (!step.done) step = await stream.next();
    expect(checkpointManager.checkpointBeforeCreate).toHaveBeenCalledWith(outputPath);
    expect(hooks()).toEqual(expect.arrayContaining(['pre-edit', 'post-edit']));
  });

  // The snapshot is checked by restoring it: the manager lives in the host
  // directory while the session works elsewhere, as in Cowork.
  describe('undo with a relative path in another working directory', () => {
    function realSetup() {
      const checkpoints = new CheckpointManager({ workingDirectory: process.cwd() });
      const handler = new ToolHandler({
        checkpointManager: checkpoints,
        hooksManager: { executeHooks: vi.fn().mockResolvedValue([]) } as never,
        marketplace: { executeTool: vi.fn() } as never,
        repairCoordinator: { isRepairEnabled: vi.fn(() => false) } as never,
      });
      handler.setWorkingDirectory(dir);
      return { checkpoints, handler };
    }

    it.each(['create_file', 'write_file', 'file_write'])('%s: the new file disappears', async (name) => {
      const { checkpoints, handler } = realSetup();
      const file = path.join(dir, 'sous', `${name}.txt`);
      const result = await handler.executeTool(call(name, { target_file: `sous/${name}.txt`, content: 'x' }));
      expect(result.success, result.error).toBe(true);
      expect(fs.existsSync(file)).toBe(true);
      expect(checkpoints.undoLast().success).toBe(true);
      expect(fs.existsSync(file)).toBe(false);
    });

    it.each([
      ['str_replace_editor', { file: 'e.txt', old_str: 'avant', new_str: 'après' }],
      ['patch', { target_file: 'e.txt', old_str: 'avant', new_str: 'après' }],
      ['file_edit', { file: 'e.txt', old_str: 'avant', new_str: 'après' }],
      ['multi_edit', { file_path: 'e.txt', edits: [{ old_string: 'avant', new_string: 'après' }] }],
      ['apply_patch', { patch: '*** Begin Patch\n*** Update File: e.txt\n@@\n-avant\n+après\n*** End Patch' }],
    ])('%s: the previous text comes back', async (name, args) => {
      const { checkpoints, handler } = realSetup();
      const file = path.join(dir, 'e.txt');
      fs.writeFileSync(file, 'avant\n');
      const result = await handler.executeTool(call(name, args));
      expect(result.success, result.error).toBe(true);
      expect(fs.readFileSync(file, 'utf8')).toBe('après\n');
      expect(checkpoints.undoLast().success).toBe(true);
      expect(fs.readFileSync(file, 'utf8')).toBe('avant\n');
    });

    it.each([true, false])('generate_document (streaming: %s): the document lands in the session and disappears', async (streaming) => {
      const { checkpoints, handler } = realSetup();
      const toolCall = call('generate_document', { type: 'docx', title: 'T', content: 'Bonjour', outputPath: 'rel.docx' });
      let result;
      if (streaming) {
        const stream = handler.executeToolStreaming(toolCall);
        let step = await stream.next();
        while (!step.done) step = await stream.next();
        result = step.value;
      } else result = await handler.executeTool(toolCall);
      expect(result.success, result.error).toBe(true);
      expect(fs.existsSync(path.join(dir, 'rel.docx'))).toBe(true);
      expect(checkpoints.undoLast().success).toBe(true);
      expect(fs.existsSync(path.join(dir, 'rel.docx'))).toBe(false);
    });
  });

  // A writer outside the known list keeps its own idea of a relative path.
  describe('writer that is not one of the editors', () => {
    const probe = 'sonde_ecriture';
    const register = (execute: () => Promise<{ success: boolean }>) => getFormalToolRegistry().register({
      name: probe,
      description: 'sonde',
      getSchema: () => ({ name: probe, description: 'sonde', parameters: { type: 'object', properties: { path: { type: 'string' } } } }),
      getMetadata: () => ({ name: probe, description: 'sonde', category: 'file_write', keywords: [], priority: 1, modifiesFiles: true }),
      isAvailable: () => true,
      execute,
    } as never, { override: true } as never);
    afterEach(() => { getFormalToolRegistry().unregister(probe); });

    it('snapshots and records the same path', async () => {
      register(async () => ({ success: true }));
      const { handler, checkpointManager } = setup();
      await handler.executeTool(call(probe, { path: 'a.txt' }));
      expect(checkpointManager.checkpointBeforeEdit).toHaveBeenCalledWith('a.txt');
      expect(checkpointManager.recordAfterEdit).toHaveBeenCalledWith('a.txt');
    });

    it('drops the snapshot when a pre-edit hook fails', async () => {
      const execute = vi.fn(async () => ({ success: true }));
      register(execute);
      const { handler, checkpointManager, failHook } = setup();
      failHook('pre-edit');
      const result = await handler.executeTool(call(probe, { path: 'a.txt' }));
      expect(result.success).toBe(false);
      expect(execute).not.toHaveBeenCalled();
      expect(checkpointManager.discardCheckpointIfUnchanged).toHaveBeenCalledWith('cp');
    });
  });
});
