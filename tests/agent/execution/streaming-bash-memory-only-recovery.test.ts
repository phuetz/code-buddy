import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolHandler } from '../../../src/agent/tool-handler.js';
import { getRestorableCompressor, resetRestorableCompressor } from '../../../src/context/restorable-compression.js';
import { getPermissionModeManager, resetPermissionModeManager } from '../../../src/security/permission-modes.js';
import { ConfirmationService } from '../../../src/utils/confirmation-service.js';

describe.skipIf(process.platform === 'win32')('streaming bash honours persistToolResults: false', () => {
  let workspace: string;
  let cwd: string;
  beforeEach(() => {
    workspace = mkdtempSync(join(tmpdir(), 'stream-memory-'));
    cwd = process.cwd();
    process.chdir(workspace);
    resetPermissionModeManager();
    getPermissionModeManager().setMode('bypassPermissions');
    ConfirmationService.getInstance().setSessionFlag('bashCommands', true);
    resetRestorableCompressor();
    vi.stubEnv('CODEBUDDY_LM_RESIZER', 'true');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    ConfirmationService.getInstance().resetSession();
    process.chdir(cwd);
    rmSync(workspace, { recursive: true, force: true });
  });

  const onDisk = (marker: string): string[] =>
    (readdirSync(workspace, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name))
      .filter((file) => readFileSync(file, 'utf8').includes(marker));

  async function run(id: string, extra?: Record<string, unknown>) {
    const handler = new ToolHandler({
      checkpointManager: { checkpointBeforeCreate: vi.fn(), checkpointBeforeEdit: vi.fn() } as never,
      hooksManager: { executeHooks: vi.fn().mockResolvedValue([]) } as never,
      marketplace: { executeTool: vi.fn() } as never,
      repairCoordinator: { isRepairEnabled: vi.fn(() => false) } as never,
    });
    // The marker is assembled by the shell so that no other trace of the command holds it.
    const stream = handler.executeToolStreaming(
      { id, type: 'function', function: { name: 'bash', arguments: JSON.stringify({ command: 'printf "%s%s\\n" memory- only-marker' }) } },
      extra,
    );
    let step = await stream.next();
    while (!step.done) step = await stream.next();
    expect(step.value.success, step.value.error).toBe(true);
    return getRestorableCompressor().restore(id, workspace, handler.getRecoverySessionId?.());
  }

  it('keeps the output in memory only', async () => {
    const restored = await run('call_ram', { persistToolResults: false });
    expect(restored.found && restored.content).toContain('memory-only-marker');
    expect(onDisk('memory-only-marker')).toEqual([]);
  });

  it('still writes the recovery file without the option', async () => {
    await run('call_disk');
    expect(onDisk('memory-only-marker').length).toBeGreaterThan(0);
  });
});
