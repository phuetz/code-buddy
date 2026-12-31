import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installPermissionModeActionHook, parseCliPermissionMode } from '../../src/cli/permission-mode-option.js';
import { applyRequestedPermissionMode } from '../../src/commands/apply-permission-mode.js';
import { handleAutonomy, handleYoloMode } from '../../src/commands/handlers/core-handlers.js';
import { PermissionModeManager, resetPermissionModeManager } from '../../src/security/permission-modes.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { AutonomyManager } from '../../src/utils/autonomy-manager.js';

const policy = vi.hoisted(() => ({ disabled: true }));
vi.mock('../../src/config/managed-settings.js', () => ({
  isPermissionBypassDisabled: () => policy.disabled,
}));

function program() {
  const action = vi.fn();
  const cli = new Command().exitOverride().configureOutput({ writeErr: () => {} })
    .option('--permission-mode <mode>', 'mode', parseCliPermissionMode)
    .option('--dangerously-skip-permissions').option('--auto-approve').option('--yolo')
    .action(action);
  const manager = new PermissionModeManager();
  installPermissionModeActionHook(cli, mode => { manager.setMode(mode); });
  return { cli, action, manager };
}

beforeEach(() => {
  policy.disabled = true;
  resetPermissionModeManager();
  // Never write a real project configuration, including when running against the old implementation.
  vi.spyOn(AutonomyManager.prototype as unknown as { saveConfig(): void }, 'saveConfig')
    .mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  ConfirmationService.getInstance().resetSession();
  resetPermissionModeManager();
});

describe('disableBypassPermissions', () => {
  it.each(['--permission-mode=bypassPermissions', '--permission-mode=dontAsk',
    '--dangerously-skip-permissions', '--auto-approve', '--yolo'])('rejects %s before the action', async flag => {
    const { cli, action } = program();
    await expect(cli.parseAsync([flag], { from: 'user' })).rejects.toThrow(/managed/i);
    expect(action).not.toHaveBeenCalled();
  });

  it('does not report a denied loop or goal mode as applied', async () => {
    await expect(applyRequestedPermissionMode({ permissionMode: 'bypassPermissions' }, undefined,
      () => 'invalid')).rejects.toThrow(/managed/i);
  });

  it.each(['on', 'safe', 'resume'])('refuses /yolo %s', action => {
    expect(handleYoloMode([action]).failed).toBe(true);
  });

  it.each(['full', 'yolo'])('refuses /autonomy %s', level => {
    expect(handleAutonomy([level]).failed).toBe(true);
  });

  it('does not arm a process or trust a saved YOLO activation under policy', () => {
    const manager = new AutonomyManager();
    manager.enableYOLO(false, { persist: false });
    expect(manager.isYOLOEnabled()).toBe(false);
    policy.disabled = false;
    manager.enableYOLO();
    expect(manager.isYOLOEnabled()).toBe(true);
    policy.disabled = true;
    expect(manager.isYOLOEnabled()).toBe(false);
  });

  it('rejects a mixed activation atomically and persists a separate limit', () => {
    const manager = new AutonomyManager();
    const before = manager.getYOLOConfig();
    const limit = before.maxAutoEdits + 1;
    manager.updateYOLOConfig({ enabled: true, maxAutoEdits: limit });
    expect(manager.getYOLOConfig()).toEqual(before);
    expect(manager['saveConfig']).not.toHaveBeenCalled();
    manager.updateYOLOConfig({ maxAutoEdits: limit });
    expect(manager.getYOLOConfig()).toMatchObject({ enabled: false, maxAutoEdits: limit });
    expect(manager['saveConfig']).toHaveBeenCalledOnce();
  });

  it('keeps the active agent and its prompt unchanged on a managed refusal', async () => {
    const { CodeBuddyAgent } = await import('../../src/agent/codebuddy-agent.js');
    const agent = {
      yoloMode: false, applySessionLimits: vi.fn(),
      promptBuilder: { updateConfig: vi.fn(), buildSystemPrompt: vi.fn() },
      getCurrentModel: vi.fn(), applyRuntimeSystemPromptAppend: vi.fn(), installPrimarySystemPrompt: vi.fn(),
    };
    CodeBuddyAgent.prototype.setYoloMode.call(agent as unknown as InstanceType<typeof CodeBuddyAgent>, true);
    expect(agent.yoloMode).toBe(false);
    expect(agent.applySessionLimits).not.toHaveBeenCalled();
    expect(agent.promptBuilder.updateConfig).not.toHaveBeenCalled();
  });

  it('ignores the auto-confirm environment shortcut for a real approval decision', async () => {
    vi.stubEnv('CODEBUDDY_HEADLESS', 'true');
    vi.stubEnv('CODEBUDDY_AUTO_CONFIRM', 'true');
    const service = ConfirmationService.getInstance();
    const request = () => service.requestConfirmation({
      operation: 'Execute tool: create_file', filename: 'example.txt', toolName: 'create_file',
      toolArgs: { path: 'example.txt', content: 'hello' }, approvalKey: 'tool-action:example',
    }, 'tool');
    expect((await request()).confirmed).toBe(false);
    policy.disabled = false;
    expect((await request()).confirmed).toBe(true);
  });

  it('blocks session-wide auto approval, including pre-existing grants', () => {
    const service = ConfirmationService.getInstance();
    service.setSessionFlag('allOperations', true);
    expect(service.getSessionFlags().allOperations).toBe(false);
    policy.disabled = false;
    service.setSessionFlag('allOperations', true);
    expect(service.getSessionFlags().allOperations).toBe(true);
    policy.disabled = true;
    expect(service.getSessionFlags().allOperations).toBe(false);
  });

  it.each(['dontAsk', 'bypassPermissions'] as const)('blocks scoped and subagent %s, preserving plan', async mode => {
    const manager = new PermissionModeManager({ mode, subagentMode: mode });
    expect(manager.getMode()).toBe('default');
    expect(manager.getSubagentMode()).toBe('default');
    manager.setMode('plan');
    manager.setBypassDisabled(false);
    manager.setSubagentMode(mode);
    expect(manager.isBypassDisabled()).toBe(true);
    expect(manager.setMode(mode)).toBe(false);
    expect(manager.getSubagentMode()).toBe('plan');
    expect(manager.withMode(mode, () => manager.getMode())).toBe('plan');
    expect(await manager.withModeAsync(mode, async () => manager.getMode())).toBe('plan');
  });

  it('preserves ordinary transitions without policy', async () => {
    policy.disabled = false;
    const { cli, action, manager } = program();
    await cli.parseAsync(['--permission-mode=bypassPermissions'], { from: 'user' });
    expect(action).toHaveBeenCalledOnce();
    expect(manager.getMode()).toBe('bypassPermissions');
  });
});
