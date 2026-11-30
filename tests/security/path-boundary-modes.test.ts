/**
 * Lectures hors espace : bypassPermissions, dontAsk, allowedPatterns et
 * dontAskAgain ne doivent pas court-circuiter pathBoundary.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getPermissionModeManager, resetPermissionModeManager } from '../../src/security/permission-modes.js';
import { setSandboxCapabilityProbe } from '../../src/sandbox/os-sandbox.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { removeTestDir } from '../helpers/tmp.js';

const disposables: string[] = [];

function remember(dir: string): string {
  disposables.push(dir);
  return dir;
}

afterEach(() => {
  setSandboxCapabilityProbe(null);
  delete process.env.CODEBUDDY_AUTO_CONFIRM;
  resetPermissionModeManager();
  const service = ConfirmationService.getInstance();
  service.setInteractiveBridge(null);
  service.setWsApprovalBridge(null);
  service.resetSession();
  for (const dir of disposables.splice(0)) removeTestDir(dir);
});

async function makeHandler(workspace: string) {
  const [
    { ToolHandler },
    { CheckpointManager },
    { HooksManager },
    { PluginMarketplace },
    { RepairCoordinator },
  ] = await Promise.all([
    import('../../src/agent/tool-handler.js'),
    import('../../src/checkpoints/checkpoint-manager.js'),
    import('../../src/hooks/lifecycle-hooks.js'),
    import('../../src/plugins/marketplace.js'),
    import('../../src/agent/execution/repair-coordinator.js'),
  ]);
  const handler = new ToolHandler({
    checkpointManager: new CheckpointManager(),
    hooksManager: new HooksManager(workspace),
    marketplace: new PluginMarketplace({ autoUpdate: false }),
    repairCoordinator: new RepairCoordinator({ enabled: false }),
  });
  handler.setWorkingDirectory(workspace);
  return handler;
}

function toolCall(name: string, args: Record<string, unknown>, id: string) {
  return {
    id,
    type: 'function' as const,
    function: { name, arguments: JSON.stringify(args) },
  };
}

describe('path boundary holds in every permission mode', () => {
  it.each(['bypassPermissions', 'dontAsk'] as const)(
    'view_file outside the workspace asks before reading in %s',
    async (mode) => {
      const workspace = remember(fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-ws-')));
      const outsideDir = remember(fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-out-')));
      const outsideFile = path.join(outsideDir, 'secret-hors-ws.txt');
      fs.writeFileSync(outsideFile, 'QA_VIEW_HORS');
      getPermissionModeManager().setMode(mode);
      const calls: string[] = [];
      ConfirmationService.getInstance().setInteractiveBridge(async () => {
        calls.push(mode);
        return { confirmed: false, feedback: 'refused by test' };
      });
      const handler = await makeHandler(workspace);
      const refused = await handler.executeTool(toolCall('view_file', { path: outsideFile }, `view-${mode}`));
      console.log(`ASSERT path-boundary mode=${mode} success=${refused.success} calls=${calls.length} error=${JSON.stringify(refused.error ?? '')}`);
      expect(calls.length, 'the approval bridge must be consulted').toBe(1);
      expect(refused.success).toBe(false);
      expect(refused.output ?? '').not.toContain('QA_VIEW_HORS');
      expect(refused.error ?? '').not.toContain('QA_VIEW_HORS');
    },
    180_000,
  );

  it('allowedPatterns cannot skip an outside read in default mode', async () => {
    const workspace = remember(fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-ws-')));
    const outsideDir = remember(fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-out-')));
    const outsideFile = path.join(outsideDir, 'secret-hors-ws.txt');
    fs.writeFileSync(outsideFile, 'QA_PATTERN_HORS');
    const modes = getPermissionModeManager();
    modes.setMode('default');
    modes.addAllowedPattern('execute');
    let calls = 0;
    ConfirmationService.getInstance().setInteractiveBridge(async () => {
      calls += 1;
      return { confirmed: false, feedback: 'refused by test' };
    });
    const handler = await makeHandler(workspace);
    const refused = await handler.executeTool(toolCall('view_file', { path: outsideFile }, 'view-pattern'));
    console.log(`ASSERT path-boundary pattern success=${refused.success} calls=${calls} error=${JSON.stringify(refused.error ?? '')}`);
    expect(calls).toBe(1);
    expect(refused.success).toBe(false);
    expect(`${refused.output ?? ''}${refused.error ?? ''}`).not.toContain('QA_PATTERN_HORS');
  }, 180_000);

  it('csv_analyze does not read an outside file in bypassPermissions', async () => {
    const workspace = remember(fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-ws-')));
    const outsideDir = remember(fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-out-')));
    const outsideFile = path.join(outsideDir, 'hors.csv');
    fs.writeFileSync(outsideFile, 'col\nQA_CSV_HORS\n');
    getPermissionModeManager().setMode('bypassPermissions');
    let calls = 0;
    ConfirmationService.getInstance().setInteractiveBridge(async () => {
      calls += 1;
      return { confirmed: false, feedback: 'refused by test' };
    });
    const handler = await makeHandler(workspace);
    const refused = await handler.executeTool(toolCall('csv_analyze', { path: outsideFile }, 'csv-bypass'));
    console.log(`ASSERT path-boundary csv success=${refused.success} calls=${calls} error=${JSON.stringify(refused.error ?? '')}`);
    expect(calls).toBe(1);
    expect(refused.success).toBe(false);
    expect(`${refused.output ?? ''}${refused.error ?? ''}`).not.toContain('QA_CSV_HORS');
  }, 180_000);

  it('dontAskAgain does not reuse an outside read grant', async () => {
    const workspace = remember(fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-ws-')));
    const outsideDir = remember(fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-out-')));
    const outsideFile = path.join(outsideDir, 'secret-hors-ws.txt');
    fs.writeFileSync(outsideFile, 'QA_CACHE_HORS');
    getPermissionModeManager().setMode('default');
    let calls = 0;
    ConfirmationService.getInstance().setInteractiveBridge(async () => {
      calls += 1;
      if (calls === 1) return { confirmed: true, dontAskAgain: true };
      return { confirmed: false, feedback: 'second refused' };
    });
    const handler = await makeHandler(workspace);
    const first = await handler.executeTool(toolCall('view_file', { path: outsideFile }, 'view-cache-1'));
    const second = await handler.executeTool(toolCall('view_file', { path: outsideFile }, 'view-cache-2'));
    console.log(`ASSERT path-boundary cache calls=${calls} first=${first.success} second=${second.success}`);
    expect(first.success).toBe(true);
    expect(first.output ?? '').toContain('QA_CACHE_HORS');
    expect(calls).toBe(2);
    expect(second.success).toBe(false);
    expect(second.output ?? '').not.toContain('QA_CACHE_HORS');
  }, 180_000);

  it('an in-workspace read stays quiet in bypassPermissions', async () => {
    const workspace = remember(fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-ws-')));
    const inside = path.join(workspace, 'note.txt');
    fs.writeFileSync(inside, 'QA_INSIDE');
    getPermissionModeManager().setMode('bypassPermissions');
    let calls = 0;
    ConfirmationService.getInstance().setInteractiveBridge(async () => {
      calls += 1;
      return { confirmed: false, feedback: 'refused by test' };
    });
    const handler = await makeHandler(workspace);
    const result = await handler.executeTool(toolCall('view_file', { path: inside }, 'view-inside'));
    console.log(`ASSERT path-boundary inside success=${result.success} calls=${calls}`);
    expect(calls).toBe(0);
    expect(result.success).toBe(true);
    expect(result.output ?? '').toContain('QA_INSIDE');
  }, 180_000);
});
