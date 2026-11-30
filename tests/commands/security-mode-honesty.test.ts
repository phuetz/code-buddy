import { afterEach, describe, expect, it } from 'vitest';
import { handleSecurity } from '../../src/commands/handlers/security-handlers.js';
import { getPermissionModeManager, resetPermissionModeManager } from '../../src/security/permission-modes.js';

describe('/security mode', () => {
  afterEach(() => {
    resetPermissionModeManager();
  });

  it.each([
    ['suggest', 'default'],
    ['auto-edit', 'acceptEdits'],
    ['full-auto', 'acceptEdits'],
    ['read-only', 'plan'],
  ])('sets the permission mode the approval gates consult (%s → %s)', (alias, expected) => {
    const result = handleSecurity(['mode', alias]);

    expect(result.failed).toBeUndefined();
    expect(getPermissionModeManager().getMode()).toBe(expected);
    expect(result.entry?.content).toContain(`permission mode ${expected}`);
  });

  it('changes a real decision: auto-edit stops asking for a file edit, read-only refuses it', () => {
    const manager = getPermissionModeManager();
    expect(manager.checkPermission('notes.txt', 'write_file')).toMatchObject({ allowed: true, prompted: true });

    handleSecurity(['mode', 'auto-edit']);
    expect(manager.checkPermission('notes.txt', 'write_file')).toMatchObject({ allowed: true, prompted: false });

    handleSecurity(['mode', 'read-only']);
    expect(manager.checkPermission('notes.txt', 'write_file')).toMatchObject({ allowed: false });
  });

  it('full-auto keeps asking for shell commands', () => {
    handleSecurity(['mode', 'full-auto']);

    expect(getPermissionModeManager().checkPermission('rm -rf build', 'bash')).toMatchObject({ allowed: true, prompted: true });
  });

  it.each(['full-access', 'auto', 'nimportequoi'])('refuses %s without changing the permission mode', (mode) => {
    getPermissionModeManager().setMode('plan');

    const result = handleSecurity(['mode', mode]);

    expect(result.failed).toBe(true);
    expect(result.entry?.content).not.toMatch(/→ permission mode/);
    expect(getPermissionModeManager().getMode()).toBe('plan');
  });

  it('shows the current permission mode and the aliases without an argument', () => {
    getPermissionModeManager().setMode('acceptEdits');

    const result = handleSecurity(['mode']);

    expect(result.failed).toBeUndefined();
    expect(result.entry?.content).toContain('Permission mode (decides approvals): acceptEdits');
    expect(result.entry?.content).toContain('suggest=default');
  });
});
