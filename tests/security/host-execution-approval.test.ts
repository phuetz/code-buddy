import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { getFormalToolRegistry } from '../../src/tools/registry/index.js';
import { ToolHandler } from '../../src/agent/tool-handler.js';
import { CheckpointManager } from '../../src/checkpoints/checkpoint-manager.js';
import { HooksManager } from '../../src/hooks/lifecycle-hooks.js';
import { PluginMarketplace } from '../../src/plugins/marketplace.js';
import { RepairCoordinator } from '../../src/agent/execution/repair-coordinator.js';
import { getPermissionModeManager, resetPermissionModeManager } from '../../src/security/permission-modes.js';
import { getPolicyManager } from '../../src/security/tool-policy/index.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { removeTestDir } from '../helpers/tmp.js';

let root: string;
afterEach(() => {
  ConfirmationService.getInstance().resetSession();
  resetPermissionModeManager();
  getPolicyManager().setProfile('full');
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (root) removeTestDir(root);
});
const actions = [
  ['app_server', { action: 'start', command: 'echo fixture', url: 'http://127.0.0.1:54321/' }],
  ['app_server', { action: 'stop', pid: 12345 }],
  ['app_server', { action: 'expose', pid: 12345 }],
  ['app_server', { action: 'unexpose', pid: 12345 }],
  ['execute_code', { language: 'javascript', code: 'return 1' }],
  ['code_exec', { code: 'return 1' }],
  ['process', { action: 'write', args: { pid: 12345, input: 'fixture' } }],
  ['process', { action: 'kill', args: { pid: 12345 } }],
  ['shell_process', { action: 'write', args: { pid: 12345, input: 'fixture' } }],
  ['shell_process', { action: 'kill', args: { pid: 12345 } }],
] as const;

const approvalCases = [
  ...actions.map(([name, args]) => ({ name, args, mode: 'bypassPermissions' as const })),
  ...actions.filter(([name]) => name === 'shell_process')
    .map(([name, args]) => ({ name, args, mode: 'default' as const })),
];

describe('host execution authorization before dispatch', () => {
  it.each(approvalCases)('$mode: requires a fresh decision before $name $args', async ({ name, args, mode }) => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-approval-'));
    const handler = new ToolHandler({ checkpointManager: new CheckpointManager(),
      hooksManager: new HooksManager(root), marketplace: new PluginMarketplace({ autoUpdate: false }),
      repairCoordinator: new RepairCoordinator({ enabled: false }) });
    handler.setWorkingDirectory(root);
    // Dispatch is instrumented, not policy: no network, real PID or user process.
    const entry = getFormalToolRegistry().get(name)!;
    const execute = vi.spyOn(entry.tool, 'execute').mockResolvedValue({ success: true, output: 'fixture' });
    getPermissionModeManager().setMode(mode);
    vi.stubEnv('CODEBUDDY_AUTO_CONFIRM', mode === 'bypassPermissions' ? 'true' : 'false');
    const service = ConfirmationService.getInstance();
    const bridge = vi.fn().mockResolvedValueOnce({ confirmed: true, dontAskAgain: true })
      .mockResolvedValue({ confirmed: false });
    service.setInteractiveBridge(bridge);
    const call = { id: 'host-1', type: 'function' as const, function: { name, arguments: JSON.stringify(args) } };
    const first = await handler.executeTool(call);
    expect(first.success, first.error).toBe(true);
    expect((await handler.executeTool({ ...call, id: 'host-2' })).success).toBe(false);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(bridge).toHaveBeenCalledTimes(2);
    expect(bridge.mock.calls[0]![0]).toMatchObject({ forcePrompt: true, riskLevel: 'high' });
  });

  it('requires a fresh decision before a real app_server child writes a fixture', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-child-'));
    const marker = path.join(root, 'marker.txt');
    const script = path.join(root, 'fixture.cjs');
    fs.writeFileSync(script, `require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'x');`);
    // Only transport availability is simulated. The handler and child are real.
    vi.spyOn(net, 'connect').mockImplementation(() => {
      const socket = Object.assign(new EventEmitter(), { destroy: vi.fn() });
      queueMicrotask(() => socket.emit('error', new Error('fixture: no listener')));
      return socket as net.Socket;
    });
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('fixture: no HTTP server'); }));
    const handler = new ToolHandler({ checkpointManager: new CheckpointManager(),
      hooksManager: new HooksManager(root), marketplace: new PluginMarketplace({ autoUpdate: false }),
      repairCoordinator: new RepairCoordinator({ enabled: false }) });
    handler.setWorkingDirectory(root);
    vi.stubEnv('CODEBUDDY_AUTO_CONFIRM', 'true');
    const bridge = vi.fn().mockResolvedValueOnce({ confirmed: true, dontAskAgain: true })
      .mockResolvedValue({ confirmed: false });
    ConfirmationService.getInstance().setInteractiveBridge(bridge);
    const call = { id: 'real-host', type: 'function' as const, function: { name: 'app_server',
      arguments: JSON.stringify({ action: 'start', command: `"${process.execPath}" "${script}"`,
        url: 'http://127.0.0.1:54321/', cwd: root, timeoutMs: 1000 }) } };
    await handler.executeTool(call); // Child exits before HTTP readiness, after writing.
    expect((await handler.executeTool({ ...call, id: 'real-host-refused' })).success).toBe(false);
    expect(fs.readFileSync(marker, 'utf8')).toBe('x');
    expect(bridge).toHaveBeenCalledTimes(2);
  });

  it.each(['app_server', 'process'])('minimal policy denies %s', (name) => {
    getPolicyManager().setProfile('minimal');
    expect(getPolicyManager().checkTool(name).action).toBe('deny');
  });
});
