import { makeTmpDir } from '../helpers/tmp.js';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runWithRefusedUnconfinedEscalation } from '../../src/tools/bash/unconfined-escalation.js';
import { BashTool } from '../../src/tools/bash/bash-tool.js';
import { ToolHandler } from '../../src/agent/tool-handler.js';
import { explainShellCommand } from '../../src/tools/bash/dry-run.js';
import { resetPermissionModeManager } from '../../src/security/permission-modes.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import type { ToolResult } from '../../src/types/index.js';

type ChangeDirectory = { changeSessionDirectory(command: string, cwd: string): Promise<ToolResult | null> };
const dirs: string[] = [];
afterEach(() => { ConfirmationService.getInstance().resetSession(); resetPermissionModeManager(); for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

describe('session directory cannot move the sandbox root outside the initial workspace', () => {
  it('blocks direct BashTool, ToolHandler and dry-run outside, including symlinks', async () => {
    const root = makeTmpDir('cb-cd-boundary-', os.tmpdir()); dirs.push(root);
    const workspace = path.join(root, 'app'); const outside = path.join(root, 'outside');
    fs.mkdirSync(workspace); fs.mkdirSync(outside); fs.mkdirSync(path.join(workspace, 'nested'));
    fs.symlinkSync(outside, path.join(workspace, 'link'));
    const bash = new BashTool();
    const escaped = await bash.execute('cd ../outside', 5000, workspace);
    expect(escaped.success, 'BashTool must not move the session outside').toBe(false);
    expect((await bash.execute('cd link', 5000, workspace)).success, 'symlink escape must be refused').toBe(false);
    expect((await bash.execute('cd nested', 5000, workspace)).success).toBe(true);
    expect((await bash.execute('cd ..', 5000)).success, 'return to initial root must work').toBe(true);
    bash.dispose();
    const handler = new ToolHandler({ checkpointManager: {} as never, hooksManager: { executeHooks: vi.fn() } as never, marketplace: {} as never, repairCoordinator: {} as never });
    handler.setWorkingDirectory(workspace);
    const result = await (handler as unknown as ChangeDirectory).changeSessionDirectory('cd ../outside', workspace);
    expect(result?.success, 'ToolHandler must not move the session outside').toBe(false);
    const dry = await explainShellCommand('cd ../outside', workspace);
    expect(dry.outcome, 'dry-run must report the boundary').toBe('needs-approval');
    let prompts = 0;
    ConfirmationService.getInstance().setInteractiveBridge(async (options) => {
      prompts += 1;
      expect(options.forcePrompt).toBe(true);
      return { confirmed: true };
    });
    const direct = new BashTool();
    try {
      expect((await direct.execute('cd ../outside', 5000, workspace)).success).toBe(false);
      expect(prompts).toBe(0);
    } finally { direct.dispose(); }
    const accepted = await (handler as unknown as ChangeDirectory).changeSessionDirectory('cd ../outside', workspace);
    expect(accepted?.success, 'a remote bridge cannot approve moving the workspace').toBe(false);
    expect(prompts).toBe(0);
    const prompt = vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({ confirmed: true });
    try {
      handler.refuseUnconfinedShellEscalation();
      expect(await (handler as unknown as ChangeDirectory).changeSessionDirectory('cd ../outside', workspace))
        .toMatchObject({ success: false, error: expect.stringMatching(/confined workspace/) });
      expect(prompt).not.toHaveBeenCalled();
      expect(handler.getWorkingDirectory()).toBe(workspace);
    } finally { prompt.mockRestore(); ConfirmationService.getInstance().setInteractiveBridge(null); }
  });

  it('applies confinement from the call, the active scope and the delegated workspace', async () => {
    const root = makeTmpDir('cb-cd-call-'); dirs.push(root);
    const workspace = path.join(root, 'project');
    fs.mkdirSync(workspace);
    const handler = new ToolHandler({
      checkpointManager: {} as never, hooksManager: { executeHooks: vi.fn(async () => []) } as never,
      marketplace: {} as never, repairCoordinator: { isRepairEnabled: () => false } as never,
    });
    handler.setWorkingDirectory(workspace);
    const call = (command: string) => ({ id: 'fixture', type: 'function' as const, function: { name: 'bash', arguments: JSON.stringify({ command }) } });
    const extra = { refuseUnconfinedShellEscalation: true };
    const refusal = { success: false, error: expect.stringMatching(/confined workspace/) };
    const prompt = vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({ confirmed: false });
    try {
      expect(await handler.executeTool(call('cd ..'), extra)).toMatchObject(refusal);
      expect((await handler.executeToolStreaming(call('cd ..'), extra).next()).value).toMatchObject(refusal);
      const change = () => (handler as unknown as ChangeDirectory).changeSessionDirectory('cd ..', workspace);
      expect(await runWithRefusedUnconfinedEscalation(change)).toMatchObject(refusal);
      Object.assign(handler, { subagentWorktreeRoot: workspace });
      expect(await change()).toMatchObject(refusal);
      expect(prompt).not.toHaveBeenCalled();
      expect(handler.getWorkingDirectory()).toBe(workspace);
      const stream = vi.spyOn(BashTool.prototype, 'executeStreaming').mockImplementation(async function* () {
        yield 'fixture';
        return { success: true };
      });
      try {
        Object.assign(handler, { subagentWorktreeRoot: undefined });
        const run = handler.executeToolStreaming(call('echo fixture'), extra);
        await run.next();
        await run.next();
        expect(stream.mock.calls[0]?.[4]).toEqual({ refuseUnconfinedEscalation: true });
      } finally { stream.mockRestore(); }
    } finally { prompt.mockRestore(); }
  });

  it('dry-run of cd uses the initial session root rather than the current directory', async () => {
    const root = makeTmpDir('cb-cd-dry-', os.tmpdir()); dirs.push(root);
    const workspace = path.join(root, 'app');
    const nested = path.join(workspace, 'nested');
    fs.mkdirSync(nested, { recursive: true });
    fs.mkdirSync(path.join(root, 'outside'));
    const fromChild = await explainShellCommand('cd ..', nested, workspace);
    expect(fromChild.outcome, 'a parent that stays inside the initial workspace must not ask').toBe('directory-change');
    const bash = new BashTool();
    expect((await bash.execute('cd nested', 5000, workspace)).success).toBe(true);
    expect((await bash.explainCommand('cd ..')).outcome).toBe('directory-change');
    expect((await bash.explainCommand('cd ../../outside')).outcome).toBe('needs-approval');
    bash.dispose();
    const handler = new ToolHandler({ checkpointManager: {} as never, hooksManager: { executeHooks: vi.fn() } as never, marketplace: {} as never, repairCoordinator: {} as never });
    handler.setWorkingDirectory(workspace);
    expect((await (handler as unknown as ChangeDirectory).changeSessionDirectory('cd nested', workspace))?.success).toBe(true);
    expect((await handler.explainSessionCommand('cd ..')).outcome).toBe('directory-change');
    expect((await handler.explainSessionCommand('cd ../../outside')).outcome).toBe('needs-approval');
  });
});
