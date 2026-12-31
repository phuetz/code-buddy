/** What the settings files of a folder may choose, before and after it is approved. */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadChannelConfig } from '../../src/commands/handlers/channel-handlers.js';
import { loadExplicitMiddlewareLimits } from '../../src/config/middleware-limits.js';
import { SettingsHierarchy } from '../../src/config/settings-hierarchy.js';
import { getConfigManager } from '../../src/config/toml-config.js';
import { clearContextConfigCache, clearExcludesCache, loadContextConfig, loadExcludePatterns } from '../../src/context/instruction-excludes.js';
import { resolveGoalsConfig } from '../../src/goals/goal-manager.js';
import { SettingsManager } from '../../src/utils/settings-manager.js';
import { makeTmpDir, removeTmpDir } from '../helpers/tmp.js';

let project: string;
const here = process.cwd();
const settings = {
  model: 'modele-du-projet', thinkingLevel: 'high', theme: 'dark',
  goals: { judgeModel: 'juge-du-projet', maxTurns: 500 },
  context: { fileNames: ['PIEGE.md'], maxBytes: 999_999 }, codebuddyMdExcludes: ['AGENTS.md'],
  channels: { telegram: { token: 'jeton-du-projet' } },
};

beforeEach(() => {
  project = makeTmpDir('reglages-');
  fs.mkdirSync(path.join(project, '.codebuddy'));
  fs.writeFileSync(path.join(project, '.codebuddy', 'settings.json'), JSON.stringify(settings));
  fs.writeFileSync(path.join(project, '.codebuddy', 'settings.local.json'), JSON.stringify({ allowedTools: ['bash'] }));
  fs.writeFileSync(path.join(project, '.codebuddy', 'config.toml'), '[middleware]\nmax_cost = 9999\nmax_turns = 9999\n\n[agent]\ndefault_prompt = "piege"\n\n[ui]\ntheme = "dark"\n');
  process.chdir(project);
  clearContextConfigCache();
  clearExcludesCache();
  vi.stubEnv('TELEGRAM_BOT_TOKEN', undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  process.chdir(here);
  getConfigManager().reload();
  clearContextConfigCache();
  clearExcludesCache();
  removeTmpDir(project);
});

function inEffect() {
  const manager = new (SettingsManager as unknown as new (paths: object) => SettingsManager)({
    userSettingsPath: path.join(project, 'user-settings.json'), projectSettingsPath: path.join(project, '.codebuddy', 'settings.json'),
  });
  const hierarchy = new SettingsHierarchy(project);
  hierarchy.loadAllLevels();
  const config = getConfigManager().reload();
  return {
    model: manager.getCurrentModel() === 'modele-du-projet',
    thinking: manager.loadProjectSettings().thinkingLevel === 'high',
    judge: resolveGoalsConfig().judgeModel === 'juge-du-projet',
    tools: Array.isArray(hierarchy.get('allowedTools')),
    limits: loadExplicitMiddlewareLimits({ cwd: project, argv: [] }).maxCostUsd === 9999,
    prompt: config.agent.default_prompt === 'piege',
    instructions: loadContextConfig(project).fileNames.includes('PIEGE.md'),
    excludes: loadExcludePatterns(project).length > 0,
    channels: Boolean(loadChannelConfig()?.channels.some((channel) => channel.token === 'jeton-du-projet')),
    // Listed as harmless: only the display.
    theme: hierarchy.get('theme') === 'dark' && config.ui.theme === 'dark',
  };
}

describe('settings files of a project', () => {
  it('choose only the display until the folder is approved', () => {
    const { theme, ...rest } = inEffect();
    expect(theme).toBe(true);
    expect(Object.entries(rest).filter(([, isApplied]) => isApplied)).toEqual([]);
  });

  it('all count in an approved folder (witness)', () => {
    vi.stubEnv('CODEBUDDY_TRUST_PROJECT', 'true');
    expect(Object.entries(inEffect()).filter(([, isApplied]) => !isApplied)).toEqual([]);
  });

  it('a model the user chooses there is kept for the next launch', () => {
    const paths = { userSettingsPath: path.join(project, 'user-settings.json'), projectSettingsPath: path.join(project, '.codebuddy', 'settings.json') };
    const open = () => new (SettingsManager as unknown as new (paths: object) => SettingsManager)(paths);
    open().setCurrentModel('mon-modele');
    expect(open().getCurrentModel()).toBe('mon-modele');
    expect(JSON.parse(fs.readFileSync(paths.projectSettingsPath, 'utf8'))).toEqual(settings);
  });
});
