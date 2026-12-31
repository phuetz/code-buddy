import fs from 'node:fs';
import { catalogMetadataFor } from '../../src/tools/metadata.js';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ToolHandler } from '../../src/agent/tool-handler.js';
import { CheckpointManager } from '../../src/checkpoints/checkpoint-manager.js';
import { HooksManager } from '../../src/hooks/lifecycle-hooks.js';
import { PluginMarketplace } from '../../src/plugins/marketplace.js';
import { RepairCoordinator } from '../../src/agent/execution/repair-coordinator.js';
import { getPermissionModeManager, resetPermissionModeManager } from '../../src/security/permission-modes.js';
import { getPolicyManager } from '../../src/security/tool-policy/index.js';
import { assertPeerToolInvokeAllowed } from '../../src/fleet/permissions.js';
import { JSReplTool } from '../../src/tools/js-repl.js';
import { JSReplExecuteTool } from '../../src/tools/registry/advanced-tools.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { removeTestDir } from '../helpers/tmp.js';

let root: string;
afterEach(() => {
  ConfirmationService.getInstance().resetSession();
  resetPermissionModeManager();
  getPolicyManager().setProfile('full');
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  if (root) removeTestDir(root);
});

function handlerAt(dir: string): ToolHandler {
  const handler = new ToolHandler({ checkpointManager: new CheckpointManager(),
    hooksManager: new HooksManager(dir), marketplace: new PluginMarketplace({ autoUpdate: false }),
    repairCoordinator: new RepairCoordinator({ enabled: false }) });
  handler.setWorkingDirectory(dir);
  return handler;
}

const call = (args: Record<string, unknown>, id = 'repl-1') => ({
  id, type: 'function' as const, function: { name: 'js_repl', arguments: JSON.stringify(args) },
});

describe('js_repl is treated as host code execution', () => {
  for (const mode of ['default', 'bypassPermissions'] as const) {
    it(`${mode}: runs only after a fresh decision, and keeps variables between approved calls`, async () => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'repl-gate-'));
      const handler = handlerAt(root);
      getPermissionModeManager().setMode(mode);
      vi.stubEnv('CODEBUDDY_AUTO_CONFIRM', 'false');
      const bridge = vi.fn().mockResolvedValue({ confirmed: false });
      ConfirmationService.getInstance().setInteractiveBridge(bridge);

      expect((await handler.executeTool(call({ action: 'execute', code: 'var kept = 40' }))).success).toBe(false);
      expect((await handler.executeTool(call({ code: 'var kept = 40' }, 'no-action'))).success).toBe(false);
      expect(bridge).toHaveBeenCalledTimes(2);
      expect(bridge.mock.calls[0]![0]).toMatchObject({ forcePrompt: true, riskLevel: 'high' });

      bridge.mockResolvedValue({ confirmed: true });
      expect((await handler.executeTool(call({ action: 'execute', code: 'var kept = 40' }, 'a'))).success).toBe(true);
      const second = await handler.executeTool(call({ action: 'execute', code: 'kept + 2' }, 'b'));
      expect(second.output).toBe('42');
      expect(bridge).toHaveBeenCalledTimes(4);
    });
  }

  it('is refused in plan mode', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'repl-plan-'));
    const handler = handlerAt(root);
    getPermissionModeManager().setMode('plan');
    vi.stubEnv('CODEBUDDY_AUTO_CONFIRM', 'true');
    const result = await handler.executeTool(call({ action: 'execute', code: '1 + 1' }));
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/plan mode/i);
  });

  it.each(['minimal', 'coding', 'messaging', 'full'] as const)('gets the same %s policy as execute_code', profile => {
    getPolicyManager().setProfile(profile);
    expect(getPolicyManager().checkTool('js_repl').action).toBe(getPolicyManager().checkTool('execute_code').action);
  });

  it('is not invocable by a fleet peer', () => {
    const metadata = catalogMetadataFor('js_repl');
    expect(metadata).toBeDefined();
    // The peer allowlist refuses first: check the card itself too.
    expect(metadata?.fleetSafe).not.toBe(true);
    expect(() => assertPeerToolInvokeAllowed({ toolName: 'js_repl', scopes: ['fleet:listen'], fleetSafe: Boolean(metadata?.fleetSafe) }))
      .toThrow(/TOOL_NOT_ALLOWED_FOR_PEER_INVOKE/);
  });

  it('describes itself truthfully', () => {
    for (const tool of [new JSReplTool(), new JSReplExecuteTool()]) {
      expect(tool.description).not.toMatch(/sandbox|no filesystem|no network/i);
    }
    expect(new JSReplTool().getMetadata().requiresConfirmation).toBe(true);
  });
});
