/**
 * The agent tool handler, outside the MCP server, requires an explicit human
 * escalation grant even when CODEBUDDY_AUTO_CONFIRM=true.
 * Kept in its own file so it does not share a worker with the MCP server spawn.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { setSandboxCapabilityProbe } from '../../src/sandbox/os-sandbox.js';
import { writeFixtureCommand } from '../helpers/shell-write-fixture.js';
import { getPermissionModeManager } from '../../src/security/permission-modes.js';
import { ConfirmationService, type ConfirmationOptions } from '../../src/utils/confirmation-service.js';
import { clearSandboxEscalationBridge, isSandboxUnavailableEscalation } from '../helpers/sandbox-escalation-bridge.js';
import { removeTestDir } from '../helpers/tmp.js';

const disposables: string[] = [];

describe('escalade shell hors du serveur MCP', () => {
  afterEach(() => {
    setSandboxCapabilityProbe(null);
    vi.unstubAllEnvs();
    for (const dir of disposables.splice(0)) removeTestDir(dir);
  });

  it.each(['auto-confirm', 'bypassPermissions'] as const)('streaming exige une approbation explicite : %s', async (mode) => {
    // A late analytics save can recreate HOME after teardown. Vitest cleans this parent after worker exit.
    const base = process.env.CODEBUDDY_VITEST_HOME_PARENT || os.tmpdir();
    const homeDir = fs.mkdtempSync(path.join(base, 'agent-bash-home-'));
    const codebuddyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bash-cbhome-'));
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bash-espace-'));
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bash-hors-'));
    disposables.push(homeDir, codebuddyHome, workspace, outsideDir);
    vi.stubEnv('HOME', homeDir);
    vi.stubEnv('USERPROFILE', homeDir);
    vi.stubEnv('CODEBUDDY_HOME', codebuddyHome);
    vi.stubEnv('CODEBUDDY_AUTO_CONFIRM', mode === 'auto-confirm' ? 'true' : undefined);
    setSandboxCapabilityProbe(() => ({
      landlock: false,
      bubblewrap: false,
      seatbelt: false,
      docker: false,
      recommended: 'none',
    }));
    const outsideFile = path.join(outsideDir, 'agent-hors.txt');
    try {
      if (mode === 'bypassPermissions') getPermissionModeManager().setMode(mode);
      expect(getPermissionModeManager().getMode()).toBe(mode === 'auto-confirm' ? 'default' : mode);
      expect(process.env.CODEBUDDY_AUTO_CONFIRM).toBe(mode === 'auto-confirm' ? 'true' : undefined);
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
      const command = writeFixtureCommand(workspace, outsideFile, 'agent');
      const call = {
        id: 'agent_bash_hors',
        type: 'function' as const,
        function: {
          name: 'bash',
          arguments: JSON.stringify({ command }),
        },
      };
      clearSandboxEscalationBridge(ConfirmationService.getInstance());
      const refused = await drain(handler.executeToolStreaming(call));
      console.log('STREAM_REFUSED', mode, JSON.stringify(refused), 'exists=', fs.existsSync(outsideFile));
      expect(refused.success).toBe(false);
      expect(fs.existsSync(outsideFile)).toBe(false);
      expect(refused.error).toContain('Approval requires');
      const approve = vi.fn(async (options: ConfirmationOptions) => ({
        confirmed: isSandboxUnavailableEscalation(options) && options.filename === command,
      }));
      ConfirmationService.getInstance().setInteractiveBridge(approve);
      const result = await drain(handler.executeToolStreaming({ ...call, id: 'agent_bash_approved' }));
      const present = fs.existsSync(outsideFile);
      console.log(
        `ASSERT agent fichier=${present ? 'PRESENT' : 'ABSENT'} succes=${result.success} texte=${JSON.stringify(result.success ? result.output : result.error)}`,
      );
      expect(approve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        operation: 'Run command outside the workspace sandbox (streaming)',
      }));
      expect(present, 'ASSERT agent fichier present').toBe(true);
      expect(result.success, 'ASSERT agent succes').toBe(true);
      expect(fs.readFileSync(outsideFile, 'utf8')).toBe('agent');
    } finally {
      clearSandboxEscalationBridge(ConfirmationService.getInstance());
      getPermissionModeManager().setMode('default');
      setSandboxCapabilityProbe(null);
    }
  }, 180_000);
});

async function drain<T>(stream: AsyncGenerator<unknown, T, unknown>): Promise<T> {
  for (;;) {
    const next = await stream.next();
    if (next.done) return next.value;
  }
}
