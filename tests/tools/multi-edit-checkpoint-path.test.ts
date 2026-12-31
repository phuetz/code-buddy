import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCheckpointManager } from '../../src/checkpoints/checkpoint-manager.js';
import { MultiEditTool } from '../../src/tools/multi-edit.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { initializeWorkspaceIsolation } from '../../src/workspace/workspace-isolation.js';

let dir: string;
let cwd: string;
beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'multi-edit-cp-')));
  cwd = process.cwd(); process.chdir(dir); initializeWorkspaceIsolation({ directory: dir });
  ConfirmationService.getInstance().setSessionFlag('fileOperations', true);
});
afterEach(() => {
  vi.restoreAllMocks(); ConfirmationService.getInstance().resetSession();
  process.chdir(cwd); fs.rmSync(dir, { recursive: true, force: true });
});

describe('MultiEditTool checkpoint path', () => {
  it('checkpoints the file it edits, under its base directory', async () => {
    fs.mkdirSync('module');
    fs.writeFileSync('module/index.ts', 'old\n');
    fs.writeFileSync('index.ts', 'other\n');
    const spy = vi.spyOn(getCheckpointManager(), 'checkpointBeforeEdit');
    const tool = new MultiEditTool();
    tool.setBaseDirectory(path.join(dir, 'module'));
    const result = await tool.execute('index.ts', [{ old_string: 'old', new_string: 'new' }]);
    expect(result.success, result.error).toBe(true);
    expect(spy).toHaveBeenCalledWith(path.join(dir, 'module', 'index.ts'));
  });
});
