import { describe, expect, it, vi } from 'vitest';
import { getSettingsManager } from '../../src/utils/settings-manager.js';
import { initializeCliLocale } from '../../src/i18n/index.js';
import { renderModelsList, renderModelsRoles, renderModelShow } from '../../src/commands/models-command.js';
import { validateOnDiskDocument } from '../../src/config/config-schema.js';

describe('models roles : surfaces réelles', () => {
  it('liste les sept rôles acceptés dans le refus d’un rôle inconnu', () => {
    const problem = validateOnDiskDocument({ model_roles: { inconnu: 'modele' } });
    expect(problem).not.toContain('Seul primary');
    for (const role of ['primary', 'fast', 'vision', 'companion', 'video', 'reasoning', 'a2a']) expect(problem).toContain(role);
  });
  it('garde les fournisseurs imposés même avec --provider et --base-url', () => {
    const output = renderModelsRoles({
      configText: '', provider: 'openai', baseURL: 'http://127.0.0.1:12345/v1',
      env: { CODEBUDDY_PROVIDER: 'ollama' },
    });
    expect(output).toContain('primary: gpt-6.1-terra [openai; fallback]');
    expect(output).toContain('companion: gpt-5.6-sol [chatgpt; fallback]');
    expect(output).toContain('video: gemini-2.5-flash [gemini; fallback]');
    expect(output).toContain('a2a: qwen3:4b [ollama; fallback]');
    expect(output).toMatch(/surface=companion/);
    expect(output).toMatch(/before per-call overrides/);
  });
  it('montre aussi les variables propres aux surfaces vidéo et pont A2A', () => {
    const output = renderModelsRoles({ configText: '', env: {
      CODEBUDDY_PROVIDER: 'openai', CODEBUDDY_DYNAMIC_MODELS: 'true',
      CODEBUDDY_VIDEO_CLOUD_MODEL: 'video-configuree', A2A_BRIDGE_DEFAULT_MODEL: 'pont-configure',
    } });
    expect(output).toContain('video: video-configuree [gemini; explicit]');
    expect(output).toContain('a2a: pont-configure [ollama; explicit]');
  });
});

it('shows the saved provider and provenance in both views and respects overrides', ({ onTestFinished }) => {
  const manager = getSettingsManager();
  const saved = vi.spyOn(manager, 'readUserSettingsIfPresent').mockReturnValue({
    provider: 'ollama', model: 'new-local', baseURL: 'http://localhost:11434/v1',
  });
  const current = vi.spyOn(manager, 'getCurrentModel').mockReturnValue('new-local');
  onTestFinished(() => { saved.mockRestore(); current.mockRestore(); });
  const options = { configText: '', env: {} };
  expect(renderModelsList(options)).toContain('primary: new-local [ollama; settings]');
  const roles = renderModelsRoles(options);
  expect(roles).toContain('primary: new-local [ollama; settings]');
  expect(roles).toContain('reasoning: new-local [ollama; session]');
  expect(roles).toContain('fast: new-local [ollama; session]');
  expect(roles).toMatch(/vision: .*\[ollama; /);
  const overrides = renderModelsRoles({ ...options, env: {
    CODEBUDDY_AUXILIARY_REASONING_MODEL: 'local-reasoner', CODEBUDDY_AUXILIARY_VISION_MODEL: 'local-image',
  } });
  expect(overrides).toContain('reasoning: local-reasoner [ollama; env]');
  expect(overrides).toContain('vision: local-image [ollama; env]');
  expect(renderModelsList({ ...options, env: { OLLAMA_MODEL: 'other' } })).toContain('primary: other [ollama; env]');
});

it('uses English by default and supports French explicitly', () => {
  expect(renderModelShow('grok-4', { configText: '' })).toContain('context: ');
  try {
    initializeCliLocale({ CODEBUDDY_LOCALE: 'fr' });
    expect(renderModelShow('grok-4', { configText: '' })).toContain('contexte: ');
    expect(renderModelsList({ configText: '' })).toContain('principal: ');
    expect(renderModelsRoles({ configText: '' })).toContain('rapide: ');
  } finally {
    initializeCliLocale({});
  }
});

it.each(['openai', 'gemini', 'anthropic', 'openrouter'])('ignores a saved Ollama model on %s', provider => {
  const manager = getSettingsManager();
  vi.spyOn(manager, 'readUserSettingsIfPresent').mockReturnValue({ provider: 'ollama', model: 'custom:8b' });
  vi.spyOn(manager, 'getCurrentModel').mockReturnValue('custom:8b');
  try {
    expect(renderModelsRoles({ provider, configText: '', env: {} })).not.toContain('custom:8b');
  } finally { vi.restoreAllMocks(); }
});

it.each([
  ['grok', 'grok-code-fast-1'], ['openai', 'gpt-6-luna'],
  ['anthropic', 'claude-haiku-5-5'], ['gemini', 'gemini-2.5-flash-lite'],
])('uses the shipped fast model of %s before the session', (provider, model) => {
  const options = { provider, configText: '', env: { CODEBUDDY_MODEL: 'expensive' } };
  expect(renderModelsRoles(options)).toContain(`fast: ${model} [${provider}; fallback]`);
  expect(renderModelsRoles({ ...options, env: { CODEBUDDY_MODEL_FAST: 'custom' } })).toContain('fast: custom');
});

it('shows explicit roles before the first Ollama tag probe', () => {
  const env = { OLLAMA_HOST: 'http://127.0.0.1:11434', CODEBUDDY_AUXILIARY_REASONING_PROVIDER: 'openai',
    OPENAI_API_KEY: 'test', CODEBUDDY_AUXILIARY_VISION_MODEL: 'my-image' };
  const roles = renderModelsRoles({ configText: '', provider: 'ollama', env });
  expect(roles).toContain('reasoning: gpt-6.1-terra [openai; env]');
  expect(roles).toContain('vision: my-image [ollama; env]');
  expect(renderModelsRoles({ configText: '', provider: 'ollama', env: { CODEBUDDY_MODEL_VISION: 'custom' } }))
    .toContain('vision: custom [ollama; env]');
});

it('accepts a new model from a named profile without dynamic discovery', () => {
  expect(renderModelsRoles({ configText: '[profiles.custom]\nactive_model = "tomorrow"\n',
    provider: 'openai', profile: 'custom', env: {} })).toContain('primary: tomorrow');
});

it('keeps a legacy unbound cloud default off Lemonade', async () => {
  const { isModelCompatibleWithProvider } = await import('../../src/providers/model-provider-compat.js');
  expect(isModelCompatibleWithProvider('grok-code-fast-1', 'lemonade')).toBe(false);
});

it.each([
  { baseURL: 'https://api.openai.com/v1', configText: '' },
  { profile: 'cloud', configText: '[profiles.cloud]\nprovider = "openai"\n' },
])('honors a connection override before reading the saved model ($profile)', options => {
  const manager = getSettingsManager();
  vi.spyOn(manager, 'readUserSettingsIfPresent').mockReturnValue({ provider: 'ollama', model: 'custom:8b' });
  try {
    expect(renderModelsRoles({ ...options, env: {} })).toContain('primary: gpt-6.1-terra [openai;');
  } finally { vi.restoreAllMocks(); }
});

it('shows a vision choice even when no primary endpoint is configured', () => {
  expect(renderModelsRoles({ configText: '', env: { CODEBUDDY_MODEL_VISION: 'custom-image' } }))
    .toContain('vision: custom-image [unknown; env]');
});

describe('built-in profiles', () => {
  it.each(['core', 'all'])('lists the roles of %s, named by the option or the environment', profile => {
    for (const dynamic of [{}, { CODEBUDDY_DYNAMIC_MODELS: 'true' }]) {
      const base = { CODEBUDDY_PROVIDER: 'openai', OPENAI_API_KEY: 'test', ...dynamic };
      expect(renderModelsRoles({ configText: '', profile, env: base })).toContain('fast: ');
      expect(renderModelsRoles({ configText: '', env: { ...base, CODEBUDDY_PROFILE: profile } })).toContain('fast: ');
      expect(renderModelsRoles({ configText: '[model_roles]\nfast = "my-fast"\n', profile, env: base })).toContain('fast: my-fast [openai; catalogue]');
    }
  });

  it('still refuses a profile that exists nowhere', () => {
    expect(() => renderModelsRoles({ configText: '', profile: 'nowhere', env: {} })).toThrow(/nowhere/);
    expect(() => renderModelsRoles({ configText: '', env: { CODEBUDDY_PROFILE: 'toString' } })).toThrow(/toString/);
  });
});

it.each([
  ['active_model = "written"\n', undefined],
  ['[profiles.work]\nprovider = "openai"\nmodel = "written"\n', 'work'],
])('puts the model written in the configuration before the variable of the provider (%#)', (configText, profile) => {
  const env = { OPENAI_API_KEY: 'test', OPENAI_MODEL: 'ambient', CODEBUDDY_DYNAMIC_MODELS: 'true' };
  const shown = renderModelsRoles({ configText, profile, env });
  expect(shown).toContain('primary: written [openai;');
  expect(renderModelsRoles({ configText: '', env })).toContain('primary: ambient [openai; env]');
});

it('reads the address at the root of config.toml like the launch', () => {
  const configText = 'baseURL = "https://api.openai.com/v1"\n';
  expect(renderModelsRoles({ configText, env: { GROK_API_KEY: 'test' } })).toContain('primary: gpt-6.1-terra [openai;');
  expect(renderModelsRoles({ configText, provider: 'anthropic', env: {} })).toContain('primary: claude-sonnet-5-5 [anthropic;');
});
