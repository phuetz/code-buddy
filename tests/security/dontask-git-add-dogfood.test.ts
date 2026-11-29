import { afterEach, expect, it, vi } from 'vitest';
import { PermissionModeManager, getPermissionModeManager, resetPermissionModeManager } from '../../src/security/permission-modes.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';

afterEach(() => { resetPermissionModeManager(); vi.unstubAllEnvs(); });
it('auto-approves a named git add like the git tool in dontAsk', () => {
  const mode = new PermissionModeManager({ mode: 'dontAsk' });
  expect(mode.checkPermission('git add -- test_somme.py', 'bash')).toMatchObject({ allowed: true, prompted: false });
});
it.each(['git add -A', 'git add .', 'git add ../secret', 'git add -- x; rm x', 'git -c core.hooksPath=x add x', 'git add $(echo x)', 'git add *', 'git add -- .env', 'git add -- .git/config'])('keeps review for %s', command => {
  expect(new PermissionModeManager({ mode: 'dontAsk' }).checkPermission(command, 'bash').prompted).toBe(true);
});
it('generic tool approval uses the actual command and preserves explicit confirmation', async () => {
  getPermissionModeManager().setMode('dontAsk');
  vi.stubEnv('CODEBUDDY_AUTO_CONFIRM', 'false');
  const service = new ConfirmationService();
  const options = { operation: 'Execute tool: bash', filename: 'bash @ fixture', toolName: 'bash', toolArgs: { command: 'git add -- test_somme.py' }, riskLevel: 'high' as const, approvalKey: 'fixture' };
  expect((await service.requestConfirmation(options, 'tool')).confirmed).toBe(true);
  expect((await service.requestConfirmation({ ...options, forcePrompt: true }, 'tool')).confirmed).toBe(false);
  expect((await service.requestConfirmation({ ...options, policyRequiresApproval: true }, 'tool')).confirmed).toBe(false);
});
it('plan mode still blocks git add', () => {
  expect(new PermissionModeManager({ mode: 'plan' }).checkPermission('git add -- test_somme.py', 'bash').allowed).toBe(false);
});
