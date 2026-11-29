import { describe, expect, it } from 'vitest';
import { PermissionModeManager } from '../../src/security/permission-modes.js';

describe('allowed patterns and plan-mode read boundaries', () => {
  it('keeps an outside read blocked even with the star pattern', () => {
    const modes = new PermissionModeManager({ mode: 'plan' });
    modes.addAllowedPattern('*');
    const decision = modes.checkPermission('execute', 'view_file', {
      workspaceRoot: '/dev/shm/fake-workspace',
      paths: ['/dev/shm/fake-outside/file.txt'],
    });
    expect(decision.allowed, 'a star must not bypass the read boundary in plan mode').toBe(false);
    expect(decision.pathBoundary).toBe('outside');
  });
  it('refuses a non-read action outside the workspace before the star pattern', () => {
    const modes = new PermissionModeManager({ mode: 'plan' });
    modes.addAllowedPattern('*');
    const decision = modes.checkPermission('printf fixture > ../outside/file', 'bash', {
      workspaceRoot: '/dev/shm/fake-workspace',
      paths: ['/dev/shm/fake-outside/file'],
    });
    expect(decision.allowed, 'a star must not widen a non-read action outside the workspace in plan mode').toBe(false);
    expect(decision.prompted).toBe(false);
    expect(decision.pathBoundary).toBe('outside');
  });

  it('still matches a star for an in-workspace non-read action in plan mode', () => {
    const modes = new PermissionModeManager({ mode: 'plan' });
    modes.addAllowedPattern('*');
    const inside = modes.checkPermission('git status', 'bash', {
      workspaceRoot: '/dev/shm/fake-workspace',
      paths: ['/dev/shm/fake-workspace/file'],
    });
    expect(inside.allowed).toBe(true);
    expect(inside.reason).toContain('pattern');
    const unscoped = modes.checkPermission('git status', 'bash');
    expect(unscoped.allowed).toBe(true);
  });

});
