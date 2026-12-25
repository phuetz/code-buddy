/**
 * Tests for Confirmation Service
 */

import { vi } from 'vitest';
import {
  ConfirmationService,
} from '../../src/utils/confirmation-service.js';

describe('ConfirmationService', () => {
  let service: ConfirmationService;
  const originalStdinIsTTY = process.stdin.isTTY;

  beforeEach(() => {
    // Reset the singleton
    (ConfirmationService as unknown as { instance: ConfirmationService | undefined }).instance = undefined;
    service = ConfirmationService.getInstance();
    delete process.env.CODEBUDDY_AUTO_CONFIRM;
    delete process.env.CODEBUDDY_SELF_IMPROVEMENT;
    Object.defineProperty(process.stdin, 'isTTY', { value: originalStdinIsTTY, configurable: true });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    if (service) {
      service.dispose();
    }
    (ConfirmationService as unknown as { instance: ConfirmationService | undefined }).instance = undefined;
    delete process.env.CODEBUDDY_AUTO_CONFIRM;
    delete process.env.CODEBUDDY_SELF_IMPROVEMENT;
  });

  describe('Singleton Pattern', () => {
    it('should return same instance', () => {
      const instance1 = ConfirmationService.getInstance();
      const instance2 = ConfirmationService.getInstance();

      expect(instance1).toBe(instance2);
    });
  });

  it('refuses a generic keyed tool with only the broad headless allOperations flag', async () => {
    vi.stubEnv('CODEBUDDY_HEADLESS', 'true');
    service.setSessionFlag('allOperations', true);
    const result = await service.requestConfirmation({
      operation: 'Execute tool: create_file',
      filename: 'create_file @ /workspace',
      toolName: 'create_file',
      toolArgs: { path: 'example.txt', content: 'hello' },
      approvalKey: 'tool-action:example',
    }, 'tool');
    expect(result.confirmed).toBe(false);
    expect(result.feedback).toContain('Approval is unavailable in headless mode');
  });

  it.each([
    { forcePrompt: true },
    { linesChanged: 101 },
  ])('keeps explicit generic approval requirements in headless mode: %o', async (extra) => {
    vi.stubEnv('CODEBUDDY_HEADLESS', 'true');
    service.setSessionFlag('allOperations', true);
    const result = await service.requestConfirmation({
      operation: 'Execute tool: create_file', filename: 'example.txt',
      toolName: 'create_file', approvalKey: 'tool-action:example', ...extra,
    }, 'tool');
    expect(result.confirmed).toBe(false);
  });

  it('keeps plan mode denial for keyed tools in headless mode', async () => {
    vi.stubEnv('CODEBUDDY_HEADLESS', 'true');
    const { getPermissionModeManager, resetPermissionModeManager } = await import('../../src/security/permission-modes.js');
    getPermissionModeManager().setMode('plan');
    try {
      service.setSessionFlag('allOperations', true);
      const result = await service.requestConfirmation({
        operation: 'Execute tool: create_file', filename: 'example.txt',
        toolName: 'create_file', approvalKey: 'tool-action:example',
      }, 'tool');
      expect(result.confirmed).toBe(false);
    } finally {
      resetPermissionModeManager();
    }
  });

  it('does not approve a keyed sandbox boundary in headless mode', async () => {
    vi.stubEnv('CODEBUDDY_HEADLESS', 'true');
    service.setSessionFlag('allOperations', true);
    const result = await service.requestConfirmation({
      operation: 'Run command outside sandbox', filename: 'npm publish',
      approvalKey: 'shell:example', riskLevel: 'high',
    }, 'bash');
    expect(result.confirmed).toBe(false);
  });

  it('rejects a forced approval in headless mode even when launched in a terminal', async () => {
    vi.stubEnv('CODEBUDDY_HEADLESS', 'true');
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    service.setSessionFlag('allOperations', true);
    let settled = false;
    const pending = service.requestConfirmation({
      operation: 'Execute command',
      filename: 'npm install',
      forcePrompt: true,
    }, 'bash').then(result => { settled = true; return result; });
    try {
      await new Promise(resolve => setImmediate(resolve));
      expect(settled).toBe(true);
      const result = await pending;
      expect(result.confirmed).toBe(false);
      expect(result.feedback).toContain('headless');
      expect(service.isPending()).toBe(false);
    } finally {
      service.rejectOperation('test cleanup');
      await pending;
      Object.defineProperty(process.stdin, 'isTTY', { value: originalStdinIsTTY, configurable: true });
    }
  });

  // Relecture « première heure » (16/10/2026) : un modèle local a redemandé
  // quatre fois `git checkout HEAD -- liste.mjs` après le même refus headless.
  // Le refus dit maintenant au modèle de ne pas réessayer, et la même opération
  // redemandée reçoit un refus explicite « déjà refusé ».
  it('tells the model not to retry a headless refusal and escalates an identical request', async () => {
    vi.stubEnv('CODEBUDDY_HEADLESS', 'true');
    const request = () => service.requestConfirmation({
      operation: 'Execute command',
      filename: 'git checkout HEAD -- liste.mjs',
      forcePrompt: true,
    }, 'bash');

    const first = await request();
    expect(first.confirmed).toBe(false);
    expect(first.feedback).toContain('headless');
    expect(first.feedback).toMatch(/do not request this same operation again/i);

    const second = await request();
    expect(second.confirmed).toBe(false);
    expect(second.feedback).toMatch(/already refused/i);
    expect(second.feedback).toContain('git checkout HEAD -- liste.mjs');

    const other = await service.requestConfirmation({
      operation: 'Execute command',
      filename: 'npm install',
      forcePrompt: true,
    }, 'bash');
    expect(other.feedback).not.toMatch(/already refused/i);
  });

  describe('Dry-Run Mode', () => {
    it('should be disabled by default', () => {
      expect(service.isDryRunMode()).toBe(false);
    });

    it('should enable dry-run mode', () => {
      service.setDryRunMode(true);
      expect(service.isDryRunMode()).toBe(true);
    });

    it('should disable dry-run mode', () => {
      service.setDryRunMode(true);
      expect(service.isDryRunMode()).toBe(true);

      service.setDryRunMode(false);
      expect(service.isDryRunMode()).toBe(false);
    });

    it('should return empty log initially', () => {
      const log = service.getDryRunLog();
      expect(Array.isArray(log)).toBe(true);
      expect(log.length).toBe(0);
    });

    it('should clear dry-run log', () => {
      service.setDryRunMode(true);
      service.clearDryRunLog();
      expect(service.getDryRunLog().length).toBe(0);
    });

    it('should format dry-run log', () => {
      const formatted = service.formatDryRunLog();
      expect(typeof formatted).toBe('string');
    });
  });

  describe('Pending State', () => {
    it('should not be pending initially', () => {
      expect(service.isPending()).toBe(false);
    });
  });

  describe('Session Management', () => {
    it('invalidates approval when a bridge changes the action preview', async () => {
      service.setInteractiveBridge(async options => {
        options.content = 'different preview';
        return { confirmed: true };
      });
      const result = await service.requestConfirmation({ operation: 'Publish', filename: 'probe',
        content: 'original preview', diffPreview: 'diff of the original action', forcePrompt: true }, 'tool');
      expect(result).toMatchObject({ confirmed: false, actionDecision: { outcome: 'invalidated' } });
    });

    it('invalidates a reused caller key when arguments change', async () => {
      const bridge = vi.fn().mockResolvedValueOnce({ confirmed: true, dontAskAgain: true })
        .mockResolvedValue({ confirmed: false });
      service.setInteractiveBridge(bridge);
      const request = { operation: 'Publish', toolName: 'probe', filename: 'probe', riskLevel: 'high' as const,
        approvalKey: 'caller-key', toolArgs: { target: 'preview' } };
      expect((await service.requestConfirmation(request, 'tool')).confirmed).toBe(true);
      expect((await service.requestConfirmation(request, 'tool')).confirmed).toBe(true);
      expect((await service.requestConfirmation({ ...request, toolArgs: { target: 'delete' } }, 'tool')).confirmed).toBe(false);
      expect(bridge).toHaveBeenCalledTimes(2);
    });

    it('fails explicitly when the review channel throws', async () => {
      service.setInteractiveBridge(async () => { throw new Error('offline'); });
      const result = await service.requestConfirmation({ operation: 'Publish', filename: 'probe', forcePrompt: true }, 'tool');
      expect(result).toMatchObject({ confirmed: false, actionDecision: { outcome: 'review_unavailable' } });
    });

    it('should reset session', () => {
      service.resetSession();
      // Should not throw
      expect(true).toBe(true);
    });

    it('should get session flags', () => {
      const flags = service.getSessionFlags();
      expect(flags).toBeDefined();
      expect(typeof flags.fileOperations).toBe('boolean');
      expect(typeof flags.bashCommands).toBe('boolean');
      expect(typeof flags.allOperations).toBe('boolean');
    });

    it('should set session flags', () => {
      service.setSessionFlag('fileOperations', true);
      const flags = service.getSessionFlags();
      expect(flags.fileOperations).toBe(true);
    });

    it('should set all operations flag', () => {
      service.setSessionFlag('allOperations', true);
      const flags = service.getSessionFlags();
      expect(flags.allOperations).toBe(true);
    });

    it('should set bash commands flag', () => {
      service.setSessionFlag('bashCommands', true);
      const flags = service.getSessionFlags();
      expect(flags.bashCommands).toBe(true);
    });

    it('caches an exact approval key without granting every Bash command', async () => {
      let prompts = 0;
      service.setInteractiveBridge(async () => {
        prompts += 1;
        return { confirmed: true, dontAskAgain: true };
      });

      const base = {
        operation: 'Run command outside sandbox',
        filename: 'systemctl --user restart lisa.service',
        riskLevel: 'high' as const,
        approvalKey: 'shell:/workspace:systemctl\0--user\0restart\0lisa.service',
      };
      expect((await service.requestConfirmation(base, 'bash')).confirmed).toBe(true);
      expect((await service.requestConfirmation(base, 'bash')).confirmed).toBe(true);
      expect(prompts).toBe(1);

      expect((await service.requestConfirmation({
        ...base,
        approvalKey: 'shell:/other:systemctl\0--user\0restart\0lisa.service',
      }, 'bash')).confirmed).toBe(true);
      expect(prompts).toBe(2);
      expect(service.getSessionFlags().bashCommands).toBe(false);
    });

    it('does not let a legacy allOperations flag bypass an exact boundary grant', async () => {
      service.setSessionFlag('allOperations', true);
      let prompts = 0;
      service.setInteractiveBridge(async () => {
        prompts += 1;
        return { confirmed: false };
      });
      const result = await service.requestConfirmation({
        operation: 'Run command outside sandbox',
        filename: 'npm publish',
        riskLevel: 'high',
        approvalKey: 'shell:/workspace:npm\0publish',
      }, 'bash');
      expect(result.confirmed).toBe(false);
      expect(prompts).toBe(1);
    });

    it('isolates identical exact grants between concurrent session contexts', async () => {
      let prompts = 0;
      service.setInteractiveBridge(async () => {
        prompts += 1;
        return { confirmed: true, dontAskAgain: true };
      });
      const request = {
        operation: 'Run command outside sandbox',
        filename: 'npm install',
        riskLevel: 'high' as const,
        approvalKey: 'shell:same-command-and-cwd',
      };

      await service.withApprovalContextAsync('session-a', () => service.requestConfirmation(request, 'bash'));
      await service.withApprovalContextAsync('session-a', () => service.requestConfirmation(request, 'bash'));
      await service.withApprovalContextAsync('session-b', () => service.requestConfirmation(request, 'bash'));
      expect(prompts).toBe(2);
    });

    it('caches generic tool approvals by exact arguments without widening legacy flags', async () => {
      const { getPermissionModeManager, resetPermissionModeManager } = await import('../../src/security/permission-modes.js');
      resetPermissionModeManager();
      getPermissionModeManager().setMode('default');
      let prompts = 0;
      service.setInteractiveBridge(async () => {
        prompts += 1;
        return { confirmed: true, dontAskAgain: true };
      });
      const base = {
        operation: 'Execute tool: browser_click',
        filename: 'browser_click @ /workspace',
        toolName: 'browser_click',
        toolArgs: { selector: '#publish' },
        approvalKey: 'tool-action:click-publish',
        riskLevel: 'high' as const,
      };

      try {
        expect((await service.requestConfirmation(base, 'tool')).confirmed).toBe(true);
        expect((await service.requestConfirmation(base, 'tool')).confirmed).toBe(true);
        expect(prompts).toBe(1);

        expect((await service.requestConfirmation({
          ...base,
          toolArgs: { selector: '#delete' },
          approvalKey: 'tool-action:click-delete',
        }, 'tool')).confirmed).toBe(true);
        expect(prompts).toBe(2);
        expect(service.getSessionFlags()).toEqual({
          fileOperations: false,
          bashCommands: false,
          allOperations: false,
        });
      } finally {
        resetPermissionModeManager();
      }
    });
  });

  describe('Confirmation Response', () => {
    it('should confirm operation', () => {
      // When there's no pending confirmation, this should not throw
      service.confirmOperation(true);
      expect(true).toBe(true);
    });

    it('should confirm with dont ask again', () => {
      service.confirmOperation(true, true);
      expect(true).toBe(true);
    });

    it('should reject operation', () => {
      service.rejectOperation();
      expect(true).toBe(true);
    });

    it('should reject operation with feedback', () => {
      service.rejectOperation('Test feedback');
      expect(true).toBe(true);
    });
  });

  describe('Dispose', () => {
    it('should dispose without errors', () => {
      service.dispose();
      expect(true).toBe(true);
    });
  });

  describe('Event Emitter', () => {
    it('should be an event emitter', () => {
      expect(typeof service.on).toBe('function');
      expect(typeof service.emit).toBe('function');
    });
  });

  describe('PolicyEngine Integration', () => {
    afterEach(async () => {
      const { PolicyEngine } = await import('../../src/security/policy-engine.js');
      PolicyEngine.getInstance().releaseKillSwitch();
    });

    it('should auto-approve allowed operations (e.g. low risk fs:write:scoped)', async () => {
      const result = await service.requestConfirmation({
        operation: 'write_file',
        filename: 'somefile.txt',
        riskLevel: 'low' as any,
      }, 'file');
      expect(result.confirmed).toBe(true);
    });

    it('should deny denied operations (e.g. when kill switch is engaged)', async () => {
      const { PolicyEngine } = await import('../../src/security/policy-engine.js');
      PolicyEngine.getInstance().engageKillSwitch('Emergency');

      const result = await service.requestConfirmation({
        operation: 'write_file',
        filename: 'somefile.txt',
        riskLevel: 'low' as any,
      }, 'file');
      expect(result.confirmed).toBe(false);
      expect(result.feedback).toContain('Kill switch engaged');
    });

    it('rejects self-improvement approval when non-interactive and no remote channel is configured', async () => {
      Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
      process.env.CODEBUDDY_AUTO_CONFIRM = 'true';

      const result = await service.requestConfirmation({
        operation: 'self_improvement',
        filename: 'D:/ExampleProjects/grok-cli-weekend',
        riskLevel: 'high' as any,
      }, 'file');

      expect(result.confirmed).toBe(false);
      expect(result.feedback).toContain('interactive terminal');
      expect(service.isPending()).toBe(false);
    });

    it('should not let auto-confirm bypass interactive self-improvement approval', async () => {
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
      process.env.CODEBUDDY_AUTO_CONFIRM = 'true';

      const pending = service.requestConfirmation({
        operation: 'self_improvement',
        filename: 'D:/ExampleProjects/grok-cli-weekend',
        riskLevel: 'high' as any,
      }, 'file');

      await new Promise((resolve) => setImmediate(resolve));
      expect(service.isPending()).toBe(true);
      service.rejectOperation('manual approval required');
      const result = await pending;

      expect(result.confirmed).toBe(false);
      expect(result.feedback).toBe('manual approval required');
    });

    it('should not let AUTO_CONFIRM or policy-allow bypass a restrictive permission mode (plan)', async () => {
      // Regression for the 0.2 hardening: shell:safe always evaluates to `allow`,
      // and CODEBUDDY_AUTO_CONFIRM short-circuits, so without the early permission-mode
      // deny check these would silently override `plan` mode (which blocks writes/bash).
      const { getPermissionModeManager, resetPermissionModeManager } = await import('../../src/security/permission-modes.js');
      getPermissionModeManager().setMode('plan');
      process.env.CODEBUDDY_AUTO_CONFIRM = 'true';
      try {
        const writeResult = await service.requestConfirmation({
          operation: 'write_file',
          filename: 'somefile.txt',
          riskLevel: 'low' as any,
        }, 'file');
        expect(writeResult.confirmed).toBe(false);
        expect(writeResult.feedback).toContain('plan mode');

        const bashResult = await service.requestConfirmation({
          operation: 'run_command',
          filename: 'find . -delete',
          riskLevel: 'low' as any,
        }, 'bash');
        expect(bashResult.confirmed).toBe(false);
      } finally {
        resetPermissionModeManager();
      }
    });
  });

  describe('Ventilated audit (gate provenance)', () => {
    it('records the deciding check + non-deterministic flag on a policy allow', async () => {
      const { auditLogger } = await import('../../src/security/audit-logger.js');
      auditLogger.clear();
      const r = await service.requestConfirmation(
        { operation: 'write_file', filename: 'x.txt', riskLevel: 'low' as any },
        'file',
      );
      expect(r.confirmed).toBe(true);
      const last = auditLogger.getEntries().at(-1)!;
      expect(last.source).toBe('gate:policy-engine');
      expect(last.action).toBe('confirmation_granted');
      expect(JSON.parse(last.details!)).toMatchObject({ provenance: 'policy-engine', deterministic: false });
    });

    it('marks a non-interactive refusal as DETERMINISTIC (no prompt can override)', async () => {
      Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
      const { auditLogger } = await import('../../src/security/audit-logger.js');
      auditLogger.clear();
      const r = await service.requestConfirmation(
        { operation: 'write_file', filename: 'y.txt', riskLevel: 'medium' as any },
        'file',
      );
      expect(r.confirmed).toBe(false);
      const denied = auditLogger.getEntriesByAction('confirmation_denied').at(-1)!;
      expect(JSON.parse(denied.details!).deterministic).toBe(true);
    });

    it('attributes a session-flag auto-approve to its provenance', async () => {
      Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
      service.setSessionFlag('allOperations', true);
      const { auditLogger } = await import('../../src/security/audit-logger.js');
      auditLogger.clear();
      const r = await service.requestConfirmation(
        { operation: 'write_file', filename: 'z.txt', riskLevel: 'medium' as any },
        'file',
      );
      expect(r.confirmed).toBe(true);
      const last = auditLogger.getEntries().at(-1)!;
      expect(last.source).toBe('gate:session-flag');
    });

    it.each([
      { confirmed: true, action: 'confirmation_granted' },
      { confirmed: false, action: 'confirmation_denied' },
    ])('records the human terminal answer (confirmed=$confirmed)', async ({ confirmed, action }) => {
      vi.stubEnv('CODEBUDDY_HEADLESS', '');
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
      const { auditLogger } = await import('../../src/security/audit-logger.js');
      auditLogger.clear();
      service.once('confirmation-requested', () => service.confirmOperation(confirmed));
      const r = await service.requestConfirmation(
        { operation: 'Run command outside the workspace sandbox', filename: 'make deploy', riskLevel: 'high' as any },
        'bash',
      );
      expect(r.confirmed).toBe(confirmed);
      const last = auditLogger.getEntries().at(-1)!;
      expect(last.source).toBe('gate:interactive-terminal');
      expect(last.action).toBe(action);
      expect(last.target).toBe('make deploy');
      expect(JSON.parse(last.details!)).toMatchObject({ provenance: 'interactive-terminal', deterministic: false });
    });
  });

  describe('acceptEdits file posture', () => {
    it('auto-approves file edits but not bash commands', async () => {
      const { getPermissionModeManager, resetPermissionModeManager } = await import('../../src/security/permission-modes.js');
      resetPermissionModeManager();
      getPermissionModeManager().setMode('acceptEdits');
      Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });

      try {
        for (const toolName of ['create_file', 'str_replace_editor']) {
          const result = await service.requestConfirmation({
            operation: `Execute tool: ${toolName}`,
            filename: `/workspace/${toolName}.txt`,
            toolName,
            riskLevel: 'medium',
          }, 'file');
          expect(result.confirmed, toolName).toBe(true);
        }

        const bashResult = await service.requestConfirmation({
          operation: 'Run command',
          filename: 'printf hello',
          riskLevel: 'medium',
        }, 'bash');
        expect(bashResult.confirmed).toBe(false);
        expect(bashResult.feedback).toContain('interactive terminal');
      } finally {
        resetPermissionModeManager();
      }
    });
  });

  describe('WebSocket approval bridge fallthrough', () => {
    it('uses remoteApproval when the WS bridge returns null', async () => {
      Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
      const requestApproval = vi.fn(async () => true);
      service.setRemoteApprovalService({
        hasChannels: () => true,
        requestApproval,
      } as never);
      service.setWsApprovalBridge(async () => null);

      const result = await service.requestConfirmation({
        operation: 'write',
        filename: 'notes.md',
        toolName: 'write_file',
        forcePrompt: true,
      }, 'file');

      expect(result).toMatchObject({ confirmed: true, actionDecision: { outcome: 'allow' } });
      expect(requestApproval).toHaveBeenCalledTimes(1);
    });
  });

});
