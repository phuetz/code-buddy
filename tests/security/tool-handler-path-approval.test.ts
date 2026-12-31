/** Real file reads must not bypass workspace boundaries via AUTO_CONFIRM. */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { setSandboxCapabilityProbe } from '../../src/sandbox/os-sandbox.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { clearSandboxEscalationBridge } from '../helpers/sandbox-escalation-bridge.js';
import { removeTestDir } from '../helpers/tmp.js';

const disposables: string[] = [];

describe('read boundary explicit approval', () => {
  afterEach(() => {
    setSandboxCapabilityProbe(null);
    delete process.env.CODEBUDDY_AUTO_CONFIRM;
    for (const dir of disposables.splice(0)) removeTestDir(dir);
  });

  it.each(['outside', 'secret'] as const)('requires a human grant under AUTO_CONFIRM: %s', async (boundary) => {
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
    process.env.CODEBUDDY_AUTO_CONFIRM = 'true';
    setSandboxCapabilityProbe(() => ({
      landlock: false,
      bubblewrap: false,
      seatbelt: false,
      docker: false,
      recommended: 'none',
    }));
    const outsideFile = boundary === 'outside' ? path.join(outsideDir, 'fixture.txt') : path.join(workspace, '.env');
    fs.writeFileSync(outsideFile, 'QA_FIXTURE=synthetic');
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
          name: 'view_file',
          arguments: JSON.stringify({
            path: outsideFile,
          }),
        },
      };
      clearSandboxEscalationBridge(ConfirmationService.getInstance());
      const refused = await handler.executeTool(call);
      expect(refused.success).toBe(false);
      expect(refused.output ?? '').not.toContain('QA_FIXTURE=synthetic');
      expect(refused.error).toContain('Approval requires');
      ConfirmationService.getInstance().setInteractiveBridge(async () => ({ confirmed: true }));
      const result = await handler.executeTool({ ...call, id: 'agent_bash_approved' });
      if (boundary === 'secret') {
        expect(result.success).toBe(false);
        expect(result.error).toContain('credential/secret file');
        return; // Explicit approval does not disable the independent secret guard.
      }
      expect(result.output).toContain('QA_FIXTURE=synthetic');
      const present = fs.existsSync(outsideFile);
      console.log(
        `ASSERT agent fichier=${present ? 'PRESENT' : 'ABSENT'} succes=${result.success} texte=${JSON.stringify(result.success ? result.output : result.error)}`,
      );
      expect(present, 'ASSERT agent fichier present').toBe(true);
      expect(result.success, 'ASSERT agent succes').toBe(true);
    } finally {
      clearSandboxEscalationBridge(ConfirmationService.getInstance());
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
  it.each(['bypassPermissions', 'dontAsk', 'allowedPattern', 'default'] as const)(
    'requires a fresh decision for each outside read under %s', async (scenario) => {
      const { getPermissionModeManager, resetPermissionModeManager } = await import('../../src/security/permission-modes.js');
      const [{ ToolHandler }, { CheckpointManager }, { HooksManager }, { PluginMarketplace }, { RepairCoordinator }] = await Promise.all([
        import('../../src/agent/tool-handler.js'), import('../../src/checkpoints/checkpoint-manager.js'),
        import('../../src/hooks/lifecycle-hooks.js'), import('../../src/plugins/marketplace.js'),
        import('../../src/agent/execution/repair-coordinator.js'),
      ]);
      const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-workspace-'));
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'boundary-outside-'));
      disposables.push(workspace, outside);
      const file = path.join(outside, 'fixture.txt');
      fs.writeFileSync(file, 'synthetic boundary fixture');
      const handler = new ToolHandler({ checkpointManager: new CheckpointManager(),
        hooksManager: new HooksManager(workspace), marketplace: new PluginMarketplace({ autoUpdate: false }),
        repairCoordinator: new RepairCoordinator({ enabled: false }) });
      handler.setWorkingDirectory(workspace);
      const manager = getPermissionModeManager();
      const service = ConfirmationService.getInstance();
      service.resetSession();
      let decisions = 0;
      service.setInteractiveBridge(async () => { decisions++; return { confirmed: true, dontAskAgain: true }; });
      try {
        manager.setMode(scenario === 'allowedPattern' ? 'default' : scenario);
        if (scenario === 'allowedPattern') manager.addAllowedPattern('execute');
        const call = { id: 'boundary', type: 'function' as const,
          function: { name: 'view_file', arguments: JSON.stringify({ path: file }) } };
        expect((await handler.executeTool(call)).success).toBe(true);
        expect((await handler.executeTool({ ...call, id: 'boundary-again' })).success).toBe(true);
        expect(decisions).toBe(2);
      } finally {
        resetPermissionModeManager();
        service.resetSession();
      }
    }, 180_000,
  );

});
