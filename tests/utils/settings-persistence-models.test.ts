import { expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getSettingsManager, SettingsManager } from '../../src/utils/settings-manager.js';

it('keeps runtime defaults off disk and preserves existing model fields on updates', () => {
  const home = mkdtempSync(join(tmpdir(), 'model-settings-'));
  try {
    const userSettingsPath = join(home, 'user-settings.json');
    Reflect.deleteProperty(SettingsManager, 'instance');
    const manager = getSettingsManager({ userSettingsPath, projectSettingsPath: join(home, 'settings.json') });
    const legacy = manager.loadUserSettings();
    manager.saveUserSettings({ provider: 'ollama' });
    manager.updateUserSetting('model', 'custom');
    const raw = JSON.parse(readFileSync(userSettingsPath, 'utf8'));
    expect(raw).not.toHaveProperty('defaultModel');
    expect(raw).not.toHaveProperty('models');
    manager.saveUserSettings(legacy);
    manager.updateUserSetting('model', 'another');
    expect(manager.readUserSettingsIfPresent({ preserveMissingModelFields: true })).toMatchObject(legacy);
    expect(manager.loadUserSettings()).toMatchObject({ ...legacy, baseURL: 'http://127.0.0.1:11434/v1' });
    expect(JSON.parse(readFileSync(userSettingsPath, 'utf8'))).toMatchObject(legacy);
  } finally {
    Reflect.deleteProperty(SettingsManager, 'instance');
    rmSync(home, { recursive: true, force: true });
  }
});
