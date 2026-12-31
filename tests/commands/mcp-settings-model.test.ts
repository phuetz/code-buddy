import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SettingsManager } from '../../src/utils/settings-manager.js';
import { trustProjectFixtures } from '../helpers/project-trust.js';

// Les réglages d'un projet ne comptent que dans un dossier approuvé.
trustProjectFixtures();

let dir: string | undefined;
afterEach(() => {
  (SettingsManager as unknown as { instance?: SettingsManager }).instance = undefined;
  if (dir) rmSync(dir, { recursive: true, force: true });
});

describe('MCP settings and model selection', () => {
  it('keeps the user default model when adding a project MCP setting', () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'mcp-settings-model-'));
    const folder = path.join(dir, '.codebuddy');
    mkdirSync(folder);
    const userSettingsPath = path.join(folder, 'user-settings.json');
    const projectSettingsPath = path.join(folder, 'settings.json');
    writeFileSync(userSettingsPath, JSON.stringify({ defaultModel: 'test-model' }));
    const manager = SettingsManager.getInstance({ userSettingsPath, projectSettingsPath });
    expect(manager.getCurrentModel()).toBe('test-model');
    manager.updateProjectSetting('mcpServers', { example: { enabled: false } });
    expect(manager.getCurrentModel()).toBe('test-model');
    expect(JSON.parse(readFileSync(projectSettingsPath, 'utf8'))).not.toHaveProperty('model');
  });

  it('preserves an explicitly selected project model', () => {
    dir = mkdtempSync(path.join(os.tmpdir(), 'mcp-settings-model-'));
    const folder = path.join(dir, '.codebuddy');
    mkdirSync(folder);
    const userSettingsPath = path.join(folder, 'user-settings.json');
    const projectSettingsPath = path.join(folder, 'settings.json');
    writeFileSync(projectSettingsPath, JSON.stringify({ model: 'project-model' }));
    const manager = SettingsManager.getInstance({ userSettingsPath, projectSettingsPath });
    manager.updateProjectSetting('mcpServers', { example: { enabled: false } });
    expect(JSON.parse(readFileSync(projectSettingsPath, 'utf8')).model).toBe('project-model');
    expect(manager.getCurrentModel()).toBe('project-model');
  });
});
