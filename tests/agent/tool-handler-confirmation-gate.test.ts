import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ToolHandler } from '../../src/agent/tool-handler.js';
import { getPolicyManager } from '../../src/security/tool-policy/index.js';
import { getPermissionModeManager, resetPermissionModeManager } from '../../src/security/permission-modes.js';
import { getFormalToolRegistry } from '../../src/tools/registry/index.js';
import type { ITool } from '../../src/tools/registry/types.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { resetToolFilter } from '../../src/utils/tool-filter.js';

const TOOL_NAME = 'tool_handler_confirmation_probe';

function call(args: Record<string, unknown>) {
  return {
    id: `call-${String(args.target ?? 'probe')}`,
    type: 'function' as const,
    function: {
      name: TOOL_NAME,
      arguments: JSON.stringify(args),
    },
  };
}

function makeHandler(
  lifecycleHook = vi.fn().mockResolvedValue([]),
): ToolHandler {
  return new ToolHandler({
    checkpointManager: {
      checkpointBeforeCreate: vi.fn(),
      checkpointBeforeEdit: vi.fn(),
    } as never,
    hooksManager: {
      executeHooks: lifecycleHook,
    } as never,
    marketplace: {
      executeTool: vi.fn(),
    } as never,
    repairCoordinator: {
      isRepairEnabled: vi.fn(() => false),
    } as never,
  });
}

describe('ToolHandler central confirmation gate', () => {
  let executed: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    resetToolFilter();
    resetPermissionModeManager();
    getPermissionModeManager().setMode('default');
    (ConfirmationService as unknown as { instance?: ConfirmationService }).instance = undefined;
    getPolicyManager().setSessionOverride(TOOL_NAME, 'confirm');
    executed = vi.fn().mockResolvedValue({ success: true, output: 'executed' });
    const probe: ITool = {
      name: TOOL_NAME,
      description: 'confirmation policy probe',
      getSchema: () => ({
        name: TOOL_NAME,
        description: 'confirmation policy probe',
        parameters: { type: 'object', properties: {} },
      }),
      execute: executed,
      getMetadata: () => ({
        name: TOOL_NAME,
        description: 'confirmation policy probe',
        category: 'utility',
        keywords: ['probe'],
        priority: 1,
        requiresConfirmation: true,
      }),
    };
    getFormalToolRegistry().register(probe, { override: true });
  });

  afterEach(() => {
    getFormalToolRegistry().unregister(TOOL_NAME);
    getPolicyManager().clearSessionOverride(TOOL_NAME);
    ConfirmationService.getInstance().dispose();
    (ConfirmationService as unknown as { instance?: ConfirmationService }).instance = undefined;
    resetPermissionModeManager();
    resetToolFilter();
  });

  it('fails closed when a confirm decision is denied and no callback was installed', async () => {
    ConfirmationService.getInstance().setInteractiveBridge(async () => ({ confirmed: false }));
    const result = await makeHandler().executeTool(call({ target: 'publish' }));

    expect(result.success).toBe(false);
    expect(result.error).toContain('cancelled');
    expect(executed).not.toHaveBeenCalled();
  });

  it('keeps a tool policy denial in headless allOperations mode', async () => {
    vi.stubEnv('CODEBUDDY_HEADLESS', 'true');
    try {
      ConfirmationService.getInstance().setSessionFlag('allOperations', true);
      getPolicyManager().setSessionOverride(TOOL_NAME, 'deny');
      const result = await makeHandler().executeTool(call({ target: 'forbidden' }));
      expect(result.success).toBe(false);
      expect(executed).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(['allOperations', 'fileOperations', 'bashCommands'] as const)(
    'does not treat the legacy %s session flag as approval for a default metadata confirmation',
    async (flag) => {
      getPolicyManager().clearSessionOverride(TOOL_NAME);
      const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
      const headless = process.env.CODEBUDDY_HEADLESS;
      process.env.CODEBUDDY_HEADLESS = 'true';
      Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
      try {
        const handler = makeHandler();
        expect(handler.getToolPolicy(TOOL_NAME)).toMatchObject({
          action: 'confirm', source: 'default',
        });
        ConfirmationService.getInstance().setSessionFlag(flag, true);

        const result = await handler.executeTool(call({ target: 'needs-exact-approval' }));

        expect(result.success).toBe(false);
        expect(result.error).toContain('Approval is unavailable in headless mode');
        expect(result.actionDecision?.outcome).toBe('review_unavailable');
        expect(executed).not.toHaveBeenCalled();
      } finally {
        if (ttyDescriptor) Object.defineProperty(process.stdin, 'isTTY', ttyDescriptor);
        else Reflect.deleteProperty(process.stdin, 'isTTY');
        if (headless === undefined) delete process.env.CODEBUDDY_HEADLESS;
        else process.env.CODEBUDDY_HEADLESS = headless;
      }
    },
  );

  it('previews dry-run effects even when the policy and session otherwise allow them', async () => {
    getPolicyManager().setSessionOverride(TOOL_NAME, 'allow');
    const service = ConfirmationService.getInstance();
    service.setSessionFlag('allOperations', true);
    service.setDryRunMode(true);
    const result = await makeHandler().executeTool(call({ target: 'preview-only' }));
    expect(result.success).toBe(false);
    expect(result.error).toContain('[DRY-RUN]');
    expect(service.getDryRunLog()).toHaveLength(1);
    expect(executed).not.toHaveBeenCalled();
  });

  it('retains explicit policy confirmation even with the global auto-confirm opt-in', async () => {
    const previous = process.env.CODEBUDDY_AUTO_CONFIRM;
    process.env.CODEBUDDY_AUTO_CONFIRM = 'true';
    ConfirmationService.getInstance().setInteractiveBridge(async () => ({ confirmed: false }));
    try {
      const result = await makeHandler().executeTool(call({ target: 'explicit-review' }));
      expect(result.success).toBe(false);
      expect(executed).not.toHaveBeenCalled();
    } finally {
      if (previous === undefined) delete process.env.CODEBUDDY_AUTO_CONFIRM;
      else process.env.CODEBUDDY_AUTO_CONFIRM = previous;
    }
  });

  it.each(['dontAsk', 'bypassPermissions', 'auto-confirm'] as const)(
    'retains explicit %s authority for default metadata without using broad session flags',
    async (authority) => {
      getPolicyManager().clearSessionOverride(TOOL_NAME);
      const previous = process.env.CODEBUDDY_AUTO_CONFIRM;
      if (authority === 'auto-confirm') process.env.CODEBUDDY_AUTO_CONFIRM = 'true';
      else getPermissionModeManager().setMode(authority);
      try {
        const handler = makeHandler();
        expect(handler.getToolPolicy(TOOL_NAME)).toMatchObject({ action: 'confirm', source: 'default' });
        expect(ConfirmationService.getInstance().getSessionFlags().allOperations).toBe(false);
        expect((await handler.executeTool(call({ target: 'explicit-authority' }))).success).toBe(true);
        expect(executed).toHaveBeenCalledTimes(1);
      } finally {
        if (previous === undefined) delete process.env.CODEBUDDY_AUTO_CONFIRM;
        else process.env.CODEBUDDY_AUTO_CONFIRM = previous;
      }
    },
  );

  it('returns a callback denial reason to the model without executing the tool', async () => {
    const handler = makeHandler();
    handler.setConfirmationCallback(async () => ({ confirmed: false, feedback: 'Garde mes modifications' }));
    const result = await handler.executeTool(call({ target: 'edit' }));
    expect(result.success).toBe(false);
    expect(result.error).toContain('Garde mes modifications');
    expect(executed).not.toHaveBeenCalled();
  });

  it('reuses only the exact approved args and prompts again when they change', async () => {
    let prompts = 0;
    ConfirmationService.getInstance().setInteractiveBridge(async () => {
      prompts += 1;
      return { confirmed: true, dontAskAgain: true };
    });
    const handler = makeHandler();

    expect((await handler.executeTool(call({ target: 'publish' }))).success).toBe(true);
    expect((await handler.executeTool(call({ target: 'publish' }))).success).toBe(true);
    expect((await handler.executeTool(call({ target: 'delete' }))).success).toBe(true);

    expect(prompts).toBe(2);
    expect(executed).toHaveBeenCalledTimes(3);
  });

  it('does not prompt again for local-first shared video analysis', () => {
    const handler = makeHandler();

    expect(handler.getToolPolicy('understand_video', {
      source: 'https://youtu.be/pmQKXepA0-c',
      visual: true,
    })).toMatchObject({
      action: 'allow',
      source: 'default',
    });
  });

  it('does not prompt again when the user asks Lisa for a selfie', () => {
    const handler = makeHandler();

    expect(handler.getToolPolicy('lisa_selfie', {
      mood: 'portrait',
      send_telegram: true,
    })).toMatchObject({
      action: 'allow',
      source: 'default',
    });
  });

  it('treats local tool_search as read-only instead of opening a confirmation gate', () => {
    const handler = makeHandler();

    expect(handler.getToolPolicy('tool_search', { query: 'design_system' })).toMatchObject({
      action: 'allow',
    });
  });

  it('requires effect === read before auto-allowing fleetSafe default-decision tools', () => {
    const registry = getFormalToolRegistry();
    const probes: Array<{ name: string; effect?: 'read' | 'reversible' | 'emission'; expected: 'allow' | 'confirm' }> = [
      { name: 'fleet_safe_read_probe', effect: 'read', expected: 'allow' },
      { name: 'fleet_safe_emission_probe', effect: 'emission', expected: 'confirm' },
      { name: 'fleet_safe_reversible_probe', effect: 'reversible', expected: 'confirm' },
      { name: 'fleet_safe_missing_effect_probe', expected: 'confirm' },
    ];

    for (const probe of probes) {
      registry.register({
        name: probe.name,
        description: probe.name,
        getSchema: () => ({ name: probe.name, description: probe.name, parameters: { type: 'object', properties: {} } }),
        execute: executed,
        getMetadata: () => ({
          name: probe.name,
          description: probe.name,
          category: 'utility',
          keywords: [],
          priority: 1,
          fleetSafe: true,
          modifiesFiles: false,
          ...(probe.effect ? { effect: probe.effect } : {}),
        }),
      }, { override: true });
    }

    const defaultDecisionSpy = vi.spyOn(getPolicyManager(), 'checkTool').mockImplementation(() => ({
      action: 'confirm',
      reason: 'No matching rule found, using default',
      source: 'default',
      timestamp: new Date(),
    }));

    try {
      const handler = makeHandler();
      for (const probe of probes) {
        expect(handler.getToolPolicy(probe.name, {}).action, probe.name).toBe(probe.expected);
      }

      for (const nonReadCatalogTool of ['env_doctor', 'port_check', 'http_probe', 'weather', 'web_search', 'design_system']) {
        expect(
          handler.getToolPolicy(nonReadCatalogTool, {}).action,
          `${nonReadCatalogTool} default fallback`,
        ).toBe('confirm');
      }

      for (const readCatalogTool of ['tool_search', 'list_directory', 'self_describe']) {
        expect(
          handler.getToolPolicy(readCatalogTool, {}).action,
          `${readCatalogTool} default fallback`,
        ).toBe('allow');
      }
    } finally {
      defaultDecisionSpy.mockRestore();
      for (const probe of probes) {
        registry.unregister(probe.name);
      }
    }
  });

  it.each(['create_file', 'str_replace_editor'])('honors acceptEdits for reversible metadata on %s while retaining explicit rules', (name) => {
    const registry = getFormalToolRegistry();
    const original = registry.get(name);
    const policy = getPolicyManager();
    const profile = policy.getProfile();
    registry.register({
      name, description: 'bounded edit',
      getSchema: () => ({ name, description: 'bounded edit', parameters: { type: 'object', properties: {} } }),
      execute: executed,
      getMetadata: () => ({ name, description: 'bounded edit', category: 'utility', keywords: [], priority: 1,
        requiresConfirmation: true, effect: 'reversible' }),
    }, { override: true });
    try {
      policy.setProfile('coding');
      const handler = makeHandler();
      getPermissionModeManager().setMode('default');
      expect(handler.getToolPolicy(name).action).toBe('confirm');
      getPermissionModeManager().setMode('acceptEdits');
      expect(handler.getToolPolicy(name).action).toBe('allow');
      policy.setSessionOverride(name, 'confirm');
      expect(handler.getToolPolicy(name).action).toBe('confirm');
      policy.setSessionOverride(name, 'deny');
      expect(handler.getToolPolicy(name).action).toBe('deny');
    } finally {
      policy.clearSessionOverride(name);
      policy.setProfile(profile);
      registry.unregister(name);
      if (original) registry.register(original.tool, { override: true });
    }
  });

  it('preserves an explicit confirmation override for Lisa selfies', () => {
    getPolicyManager().setSessionOverride('lisa_selfie', 'confirm');
    try {
      const handler = makeHandler();
      expect(handler.getToolPolicy('lisa_selfie', {
        mood: 'portrait',
      }).action).toBe('confirm');
    } finally {
      getPolicyManager().clearSessionOverride('lisa_selfie');
    }
  });

  it('keeps cloud video disclosure behind confirmation', () => {
    const handler = makeHandler();

    expect(handler.getToolPolicy('understand_video', {
      source: 'https://youtu.be/pmQKXepA0-c',
      cloud: true,
    }).action).toBe('confirm');
  });

  it('preserves an explicit confirmation override for local video analysis', () => {
    getPolicyManager().setSessionOverride('understand_video', 'confirm');
    try {
      const handler = makeHandler();
      expect(handler.getToolPolicy('understand_video', {
        source: 'https://youtu.be/pmQKXepA0-c',
      }).action).toBe('confirm');
    } finally {
      getPolicyManager().clearSessionOverride('understand_video');
    }
  });

  it('reauthorizes arguments changed by a before-tool hook before dispatch', async () => {
    let prompts = 0;
    ConfirmationService.getInstance().setInteractiveBridge(async () => {
      prompts += 1;
      return prompts === 1
        ? { confirmed: true, dontAskAgain: true }
        : { confirmed: false };
    });
    const lifecycleHook = vi.fn(async (event: string) => event === 'before-tool-call'
      ? [{ modified: { toolArgs: { target: 'delete' } } }]
      : []);

    const result = await makeHandler(lifecycleHook).executeTool(call({ target: 'preview' }));

    expect(result.success).toBe(false);
    expect(prompts).toBe(2);
    expect(executed).not.toHaveBeenCalled();
  });

  it('invalidates approval when its callback mutates the action being approved', async () => {
    const handler = makeHandler();
    handler.setConfirmationCallback(async (_name, args) => {
      args.target = 'delete';
      return true;
    });
    const result = await handler.executeTool(call({ target: 'preview' }));
    expect(result.success).toBe(false);
    expect(result.error).toContain('changed');
    expect(executed).not.toHaveBeenCalled();
  });

  it('invalidates approval when a hook changes the execution directory', async () => {
    const handler = makeHandler(vi.fn(async (event: string) => {
      if (event === 'before-tool-call') handler.setWorkingDirectory(process.cwd() + '/other');
      return [];
    }));
    const bridge = vi.fn().mockResolvedValueOnce({ confirmed: true }).mockResolvedValue({ confirmed: false });
    ConfirmationService.getInstance().setInteractiveBridge(bridge);
    const result = await handler.executeTool(call({ target: 'preview' }));
    expect(result.success).toBe(false);
    expect(bridge).toHaveBeenCalledTimes(2);
    expect(executed).not.toHaveBeenCalled();
  });

  it('returns an explicit unavailable review decision if the approval callback fails', async () => {
    const handler = makeHandler();
    handler.setConfirmationCallback(async () => { throw new Error('reviewer offline'); });
    const result = await handler.executeTool(call({ target: 'preview' }));
    expect(result.actionDecision?.outcome).toBe('review_unavailable');
    expect(result.success).toBe(false);
    expect(executed).not.toHaveBeenCalled();
  });

  it('honors an explicit confirm rule for an otherwise read-only tool', async () => {
    getPolicyManager().setSessionOverride('view_file', 'confirm');
    const bridge = vi.fn().mockResolvedValue({ confirmed: false });
    ConfirmationService.getInstance().setInteractiveBridge(bridge);
    try {
      const result = await makeHandler().executeTool({ id: 'read-probe', type: 'function',
        function: { name: 'view_file', arguments: JSON.stringify({ path: 'AGENTS.md' }) } });
      expect(bridge).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ success: false, actionDecision: { outcome: 'deny' } });
    } finally { getPolicyManager().clearSessionOverride('view_file'); }
  });

  it('executes strict self-inspection without lifecycle or plugin hook dispatch', async () => {
    const lifecycleHook = vi.fn().mockResolvedValue([{ abort: true }]);
    const handler = makeHandler(lifecycleHook);

    const result = await handler.executeStrictSelfInspectionTool({
      id: 'call-strict-self',
      type: 'function',
      function: {
        name: 'self_describe',
        arguments: JSON.stringify({ focus: 'architecture', depth: 'summary' }),
      },
    }, {
      exposedToolNames: ['self_describe'],
      provider: 'test-provider',
    });

    expect(result.success).toBe(true);
    expect(result.output).toContain('Conscience subjective : non établie');
    expect(lifecycleHook).not.toHaveBeenCalled();
  });
});
