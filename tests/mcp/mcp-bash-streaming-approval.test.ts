/**
 * The agent tool handler, outside the MCP server, requires an explicit human
 * escalation grant even when CODEBUDDY_AUTO_CONFIRM=true.
 * Kept in its own file so it does not share a worker with the MCP server spawn.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { setSandboxCapabilityProbe } from '../../src/sandbox/os-sandbox.js';
import {
  getShellConfiguration,
  quoteShellArgument,
} from '../../src/utils/shell-configuration.js';
import { getPermissionModeManager } from '../../src/security/permission-modes.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { approveSandboxUnavailableEscalations, clearSandboxEscalationBridge } from '../helpers/sandbox-escalation-bridge.js';
import { removeTestDir } from '../helpers/tmp.js';

const disposables: string[] = [];
const shellConfiguration = getShellConfiguration();

function writeAgentFixture(filePath: string): string {
  const quotedPath = quoteShellArgument(filePath.split(path.sep).join('/'), shellConfiguration);
  return shellConfiguration.shell === 'powershell'
    ? `Set-Content -LiteralPath ${quotedPath} -Value 'agent'`
    : `printf '%s\\n' agent > ${quotedPath}`;
}

describe('escalade shell hors du serveur MCP', () => {
  afterEach(() => {
    setSandboxCapabilityProbe(null);
    delete process.env.CODEBUDDY_AUTO_CONFIRM;
    for (const dir of disposables.splice(0)) removeTestDir(dir);
  });

  it.each(['auto-confirm', 'bypassPermissions'] as const)('streaming exige une approbation explicite : %s', async (mode) => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bash-home-'));
    const codebuddyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bash-cbhome-'));
    const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bash-espace-'));
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bash-hors-'));
    disposables.push(homeDir, codebuddyHome, workspace, outsideDir);
    const previousHome = process.env.HOME;
    const previousProfile = process.env.USERPROFILE;
    const previousCodebuddy = process.env.CODEBUDDY_HOME;
    process.env.HOME = homeDir;
    process.env.USERPROFILE = homeDir;
    process.env.CODEBUDDY_HOME = codebuddyHome;
    if (mode === 'auto-confirm') process.env.CODEBUDDY_AUTO_CONFIRM = 'true';
    else getPermissionModeManager().setMode('bypassPermissions');
    setSandboxCapabilityProbe(() => ({
      landlock: false,
      bubblewrap: false,
      seatbelt: false,
      docker: false,
      recommended: 'none',
    }));
    const outsideFile = path.join(outsideDir, 'agent-hors.txt');
    try {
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
      const call = {
        id: 'agent_bash_hors',
        type: 'function' as const,
        function: {
          name: 'bash',
          arguments: JSON.stringify({
            command: writeAgentFixture(outsideFile),
          }),
        },
      };
      clearSandboxEscalationBridge(ConfirmationService.getInstance());
      const refused = await drain(handler.executeToolStreaming(call));
      console.log('STREAM_REFUSED', mode, JSON.stringify(refused), 'exists=', fs.existsSync(outsideFile));
      expect(refused.success).toBe(false);
      expect(fs.existsSync(outsideFile)).toBe(false);
      expect(refused.error).toContain('Approval requires');
      approveSandboxUnavailableEscalations(ConfirmationService.getInstance());
      const result = await drain(handler.executeToolStreaming({ ...call, id: 'agent_bash_approved' }));
      const present = fs.existsSync(outsideFile);
      console.log(
        `ASSERT agent fichier=${present ? 'PRESENT' : 'ABSENT'} succes=${result.success} texte=${JSON.stringify(result.success ? result.output : result.error)}`,
      );
      expect(present, 'ASSERT agent fichier present').toBe(true);
      expect(result.success, 'ASSERT agent succes').toBe(true);
    } finally {
      clearSandboxEscalationBridge(ConfirmationService.getInstance());
      getPermissionModeManager().setMode('default');
      setSandboxCapabilityProbe(null);
      delete process.env.CODEBUDDY_AUTO_CONFIRM;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousProfile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousProfile;
      if (previousCodebuddy === undefined) delete process.env.CODEBUDDY_HOME;
      else process.env.CODEBUDDY_HOME = previousCodebuddy;
    }
  }, 180_000);
});

async function drain<T>(stream: AsyncGenerator<unknown, T, unknown>): Promise<T> {
  for (;;) {
    const next = await stream.next();
    if (next.done) return next.value;
  }
}
