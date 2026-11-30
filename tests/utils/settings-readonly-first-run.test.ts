import { mkdtemp, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { SettingsManager } from '../../src/utils/settings-manager.js';

describe('fresh profile settings reads', () => {
  it('does not save an unselected cloud provider during diagnostics', async () => {
    const root = await mkdtemp(join(tmpdir(), 'settings-readonly-'));
    const userSettingsPath = join(root, 'home', 'user-settings.json');
    try {
      const manager = SettingsManager.getInstance({ userSettingsPath, projectSettingsPath: join(root, 'project', 'settings.json') });
      manager.loadUserSettings();
      manager.getBaseURL();
      manager.getCurrentModel();
      await expect(access(userSettingsPath)).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
