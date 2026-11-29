import { describe, expect, it } from 'vitest';
import { PermissionModeManager } from '../../src/security/permission-modes.js';

describe('host processes require a decision in dontAsk mode', () => {
  it.each(['execute_code', 'app_server'])('%s requires confirmation', (tool) => {
    const manager = new PermissionModeManager({ mode: 'dontAsk' });
    expect(manager.checkPermission('execute', tool).prompted, `${tool} must require a fresh decision`).toBe(true);
  });
});
