import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { SettingsManager, getSettingsManager } from '../../src/utils/settings-manager.js';
import { logger } from '../../src/utils/logger.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

function resetSettingsManager(): void {
  (SettingsManager as unknown as { instance: SettingsManager | undefined }).instance = undefined;
}

describe('user-settings.json empty-file repair', () => {
  let tmpDir: string;
  let userSettingsPath: string;
  let projectSettingsPath: string;

  beforeEach(() => {
    tmpDir = makeTmpDir('settings-repair-');
    const cfg = path.join(tmpDir, '.codebuddy');
    fs.mkdirSync(cfg, { recursive: true });
    userSettingsPath = path.join(cfg, 'user-settings.json');
    projectSettingsPath = path.join(cfg, 'settings.json');
    resetSettingsManager();
  });

  afterEach(() => {
    resetSettingsManager();
    removeTestDir(tmpDir);
  });

  it('rewrites an empty user-settings.json with an empty object and restores runtime defaults once, and logs it', () => {
    fs.writeFileSync(userSettingsPath, '');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const manager = getSettingsManager({ userSettingsPath, projectSettingsPath });
    const loaded = manager.loadUserSettings();
    expect(loaded.defaultModel).toBeTruthy();
    const rewritten = fs.readFileSync(userSettingsPath, 'utf8');
    expect(JSON.parse(rewritten)).toEqual({});
    expect(manager.loadUserSettings().defaultModel).toBe(loaded.defaultModel);
    expect(fs.readFileSync(userSettingsPath, 'utf8')).toBe(rewritten);
    const repairLogs = warn.mock.calls.filter((call) =>
      String(call[0]).includes('restored defaults once'),
    );
    expect(repairLogs).toHaveLength(1);
    manager.loadUserSettings();
    const repairLogsAfter = warn.mock.calls.filter((call) =>
      String(call[0]).includes('restored defaults once'),
    );
    expect(repairLogsAfter).toHaveLength(1);
    warn.mockRestore();
  });
});
