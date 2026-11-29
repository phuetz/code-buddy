import { afterEach, describe, expect, it } from 'vitest';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { getPermissionModeManager } from '../../src/security/permission-modes.js';

afterEach(() => { delete process.env.CODEBUDDY_HEADLESS; });

describe('session reset invalidates decisions already in flight', () => {
  it.each(['ws', 'mcp', 'interactive'] as const)('%s cannot authorize after reset or retain a grant', async (kind) => {
    process.env.CODEBUDDY_HEADLESS = 'true';
    getPermissionModeManager().setMode('default');
    const service = new ConfirmationService();
    let resolve!: (value: { confirmed: boolean; dontAskAgain: boolean }) => void;
    const bridge = () => new Promise<{ confirmed: boolean; dontAskAgain: boolean }>((r) => { resolve = r; });
    if (kind === 'ws') service.setWsApprovalBridge(bridge);
    if (kind === 'mcp') service.setMcpApprovalBridge(bridge);
    if (kind === 'interactive') service.setInteractiveBridge(bridge);
    const pending = service.requestConfirmation({ operation: 'test', filename: 'echo ok', policyRequiresApproval: true, approvalKey: 'old-session' }, 'bash');
    expect(resolve, 'bridge must have started').toBeTypeOf('function');
    service.resetSession();
    resolve({ confirmed: true, dontAskAgain: true });
    const result = await pending;
    expect(result.confirmed, `${kind} response from old session must be refused`).toBe(false);
    expect(service.getSessionFlags().bashCommands).toBe(false);
    const next = await service.requestConfirmation({ operation: 'test', filename: 'echo ok', policyRequiresApproval: true, approvalKey: 'old-session' }, 'bash');
    expect(next.confirmed, 'an old response must not create a reusable grant').toBe(false);
  });
  it('invalidates an outstanding remote decision', async () => {
    getPermissionModeManager().setMode('default');
    const service = new ConfirmationService();
    let release!: (approved: boolean) => void;
    service.setRemoteApprovalService({
      hasChannels: () => true,
      requestApproval: () => new Promise<boolean>((resolve) => { release = resolve; }),
    } as never);
    const pending = service.requestConfirmation({ operation: 'test', filename: 'echo ok', forcePrompt: true }, 'bash');
    expect(release, 'remote request must be in flight').toBeTypeOf('function');
    service.resetSession();
    release(true);
    expect((await pending).confirmed, 'late remote response must be refused').toBe(false);
  });

  it('cancels a pending terminal decision on reset', async () => {
    getPermissionModeManager().setMode('default');
    const descriptor = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    try {
      const service = new ConfirmationService();
      const pending = service.requestConfirmation({ operation: 'test', filename: 'echo ok', forcePrompt: true }, 'bash');
      expect(service.isPending()).toBe(true);
      service.resetSession();
      expect((await pending).confirmed).toBe(false);
      expect(service.isPending()).toBe(false);
    } finally {
      if (descriptor) Object.defineProperty(process.stdin, 'isTTY', descriptor);
      else Reflect.deleteProperty(process.stdin, 'isTTY');
    }
  });

});
