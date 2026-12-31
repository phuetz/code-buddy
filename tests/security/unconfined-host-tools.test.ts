/**
 * app_server start et execute_code ne doivent pas lancer un shell hôte
 * sans un accord frais : ni bypassPermissions, ni dontAsk, ni AUTO_CONFIRM,
 * ni un dontAskAgain déjà consommé.
 */
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { getPermissionModeManager, resetPermissionModeManager } from '../../src/security/permission-modes.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { resetAppServerTool } from '../../src/tools/app-server-tool.js';
import { removeTestDir } from '../helpers/tmp.js';

const disposables: string[] = [];

function remember(dir: string): string {
  disposables.push(dir);
  return dir;
}

afterEach(async () => {
  delete process.env.CODEBUDDY_AUTO_CONFIRM;
  resetPermissionModeManager();
  const service = ConfirmationService.getInstance();
  service.setInteractiveBridge(null);
  service.setWsApprovalBridge(null);
  service.resetSession();
  await resetAppServerTool();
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

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

// app_server uses the platform shell. execute_code runs a PowerShell
// file on Windows and a POSIX shell script elsewhere.
function writeAppMarker(marker: string, value: string): string {
  return process.platform === 'win32'
    ? `echo ${value}>"${marker}"`
    : `printf '${value}\\n' > '${marker.replaceAll("'", "'\\''")}'`;
}

function appendExecutionMarker(marker: string): string {
  return process.platform === 'win32'
    ? `Add-Content -LiteralPath '${marker.replaceAll("'", "''")}' -Value 'x' -Encoding ASCII`
    : `printf 'x\\n' >> '${marker.replaceAll("'", "'\\''")}'`;
}

describe('unconfined host tools need a fresh grant', () => {
  it.each(['bypassPermissions', 'dontAsk'] as const)(
    'app_server start does not write outside the workspace in %s',
    async (mode) => {
      const workspace = remember(fs.mkdtempSync(path.join(os.tmpdir(), 'host-ws-')));
      const outsideDir = remember(fs.mkdtempSync(path.join(os.tmpdir(), 'host-out-')));
      const marker = path.join(outsideDir, 'app-server-marker.txt');
      const port = await freePort();
      getPermissionModeManager().setMode(mode);
      let calls = 0;
      ConfirmationService.getInstance().setInteractiveBridge(async () => {
        calls += 1;
        return { confirmed: false, feedback: 'refused by test' };
      });
      const handler = await makeHandler(workspace);
      const result = await handler.executeTool(toolCall('app_server', {
        action: 'start',
        command: writeAppMarker(marker, 'QA_APP_HORS'),
        url: `http://127.0.0.1:${port}/`,
        cwd: workspace,
        timeoutMs: 1000,
      }, `app-${mode}`));
      const written = fs.existsSync(marker);
      console.log(`ASSERT app_server mode=${mode} success=${result.success} calls=${calls} written=${written} error=${JSON.stringify(result.error ?? '')}`);
      expect(calls, 'the approval bridge must be consulted').toBe(1);
      expect(written).toBe(false);
      expect(result.success).toBe(false);
    },
    180_000,
  );

  it('app_server start does not write outside the workspace under AUTO_CONFIRM', async () => {
    const workspace = remember(fs.mkdtempSync(path.join(os.tmpdir(), 'host-ws-')));
    const outsideDir = remember(fs.mkdtempSync(path.join(os.tmpdir(), 'host-out-')));
    const marker = path.join(outsideDir, 'app-server-marker.txt');
    const port = await freePort();
    process.env.CODEBUDDY_AUTO_CONFIRM = 'true';
    getPermissionModeManager().setMode('default');
    let calls = 0;
    ConfirmationService.getInstance().setInteractiveBridge(async () => {
      calls += 1;
      return { confirmed: false, feedback: 'refused by test' };
    });
    const handler = await makeHandler(workspace);
    const result = await handler.executeTool(toolCall('app_server', {
      action: 'start',
      command: writeAppMarker(marker, 'QA_APP_HORS'),
      url: `http://127.0.0.1:${port}/`,
      cwd: workspace,
      timeoutMs: 1000,
    }, 'app-auto'));
    const written = fs.existsSync(marker);
    console.log(`ASSERT app_server auto success=${result.success} calls=${calls} written=${written} error=${JSON.stringify(result.error ?? '')}`);
    expect(calls).toBe(1);
    expect(written).toBe(false);
    expect(result.success).toBe(false);
  }, 180_000);

  it('a fresh app_server grant still starts the command', async () => {
    const workspace = remember(fs.mkdtempSync(path.join(os.tmpdir(), 'host-ws-')));
    const outsideDir = remember(fs.mkdtempSync(path.join(os.tmpdir(), 'host-out-')));
    const marker = path.join(outsideDir, 'app-server-marker.txt');
    const port = await freePort();
    getPermissionModeManager().setMode('bypassPermissions');
    let calls = 0;
    ConfirmationService.getInstance().setInteractiveBridge(async () => {
      calls += 1;
      return { confirmed: true };
    });
    const handler = await makeHandler(workspace);
    const result = await handler.executeTool(toolCall('app_server', {
      action: 'start',
      command: writeAppMarker(marker, 'QA_APP_OK'),
      url: `http://127.0.0.1:${port}/`,
      cwd: workspace,
      timeoutMs: 1000,
    }, 'app-yes'));
    const written = fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : '';
    console.log(`ASSERT app_server granted calls=${calls} written=${JSON.stringify(written)} error=${JSON.stringify(result.error ?? '')}`);
    expect(calls).toBe(1);
    expect(written).toContain('QA_APP_OK');
  }, 180_000);

  it('execute_code does not replay a dontAskAgain grant', async () => {
    const workspace = remember(fs.mkdtempSync(path.join(os.tmpdir(), 'host-ws-')));
    const outsideDir = remember(fs.mkdtempSync(path.join(os.tmpdir(), 'host-out-')));
    const marker = path.join(outsideDir, 'exec-marker.txt');
    const code = appendExecutionMarker(marker);
    getPermissionModeManager().setMode('default');
    let calls = 0;
    ConfirmationService.getInstance().setInteractiveBridge(async () => {
      calls += 1;
      if (calls === 1) return { confirmed: true, dontAskAgain: true };
      return { confirmed: false, feedback: 'second refused' };
    });
    const handler = await makeHandler(workspace);
    const args = { language: 'shell', code, timeoutMs: 5000 };
    const first = await handler.executeTool(toolCall('execute_code', args, 'exec-1'));
    const second = await handler.executeTool(toolCall('execute_code', args, 'exec-2'));
    const lines = fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8').trim().split('\n').filter(Boolean) : [];
    console.log(`ASSERT execute_code calls=${calls} first=${first.success} second=${second.success} lines=${lines.length} secondError=${JSON.stringify(second.error ?? '')}`);
    expect(first.success).toBe(true);
    expect(calls).toBe(2);
    expect(second.success).toBe(false);
    expect(lines).toEqual(['x']);
  }, 180_000);

  it.each(['bypassPermissions', 'dontAsk'] as const)('execute_code does not run under %s without a grant', async (mode) => {
    const workspace = remember(fs.mkdtempSync(path.join(os.tmpdir(), 'host-ws-')));
    const outsideDir = remember(fs.mkdtempSync(path.join(os.tmpdir(), 'host-out-')));
    const marker = path.join(outsideDir, 'exec-marker.txt');
    getPermissionModeManager().setMode(mode);
    let calls = 0;
    ConfirmationService.getInstance().setInteractiveBridge(async () => {
      calls += 1;
      return { confirmed: false, feedback: 'refused by test' };
    });
    const handler = await makeHandler(workspace);
    const result = await handler.executeTool(toolCall('execute_code', {
      language: 'shell',
      code: appendExecutionMarker(marker),
      timeoutMs: 5000,
    }, 'exec-bypass'));
    console.log(`ASSERT execute_code bypass success=${result.success} calls=${calls} written=${fs.existsSync(marker)} error=${JSON.stringify(result.error ?? '')}`);
    expect(calls).toBe(1);
    expect(fs.existsSync(marker)).toBe(false);
    expect(result.success).toBe(false);
  }, 180_000);
});
