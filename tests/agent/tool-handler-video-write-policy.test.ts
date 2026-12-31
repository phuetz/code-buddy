import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolHandler } from '../../src/agent/tool-handler.js';
import { getPolicyManager } from '../../src/security/tool-policy/index.js';
import { getPermissionModeManager, resetPermissionModeManager } from '../../src/security/permission-modes.js';
import { WritePolicy } from '../../src/security/write-policy.js';
import { getFormalToolRegistry } from '../../src/tools/registry/index.js';
import type { ITool } from '../../src/tools/registry/types.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { resetToolFilter } from '../../src/utils/tool-filter.js';

const call = (args: Record<string, unknown>) => ({
  id: `call-${String(args.operation)}`,
  type: 'function' as const,
  function: { name: 'video', arguments: JSON.stringify(args) },
});

function makeHandler(): ToolHandler {
  return new ToolHandler({
    checkpointManager: { checkpointBeforeCreate: vi.fn(), checkpointBeforeEdit: vi.fn() } as never,
    hooksManager: { executeHooks: vi.fn().mockResolvedValue([]) } as never,
    marketplace: { executeTool: vi.fn() } as never,
    repairCoordinator: { isRepairEnabled: vi.fn(() => false) } as never,
  });
}

describe('ToolHandler applies the write policy to the video tool', () => {
  let executed: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    resetToolFilter();
    resetPermissionModeManager();
    getPermissionModeManager().setMode('default');
    WritePolicy.resetInstance();
    WritePolicy.getInstance().setMode('strict');
    getPolicyManager().setSessionOverride('video', 'allow');
    executed = vi.fn().mockResolvedValue({ success: true, output: 'executed' });
    const probe: ITool = {
      name: 'video',
      description: 'video probe',
      getSchema: () => ({ name: 'video', description: 'video probe', parameters: { type: 'object', properties: {} } }),
      execute: executed,
      getMetadata: () => ({ name: 'video', description: 'video probe', category: 'utility', keywords: ['video'], priority: 1 }),
    };
    getFormalToolRegistry().register(probe, { override: true });
  });
  afterEach(() => {
    getFormalToolRegistry().unregister('video');
    getPolicyManager().clearSessionOverride('video');
    WritePolicy.resetInstance();
    ConfirmationService.getInstance().dispose();
    resetPermissionModeManager();
  });

  it.each(['extract_frames', 'thumbnail', 'extract_audio'])('strict policy blocks %s', async operation => {
    const result = await makeHandler().executeTool(call({ operation, path: 'c.mp4', output_dir: 'out' }));
    expect(result.success).toBe(false);
    expect(result.error).toContain('WritePolicy');
    expect(executed).not.toHaveBeenCalled();
  });

  it('strict policy leaves read-only operations alone', async () => {
    const result = await makeHandler().executeTool(call({ operation: 'info', path: 'c.mp4' }));
    expect(result.success).toBe(true);
    expect(executed).toHaveBeenCalled();
  });
});
