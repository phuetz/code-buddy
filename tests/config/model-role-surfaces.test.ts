import { describe, expect, it } from 'vitest';
import { renderModelsRoles } from '../../src/commands/models-command.js';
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
    expect(output).toContain('principal: gpt-4o [openai; fallback]');
    expect(output).toContain('compagnon: gpt-5.6-sol [chatgpt; fallback]');
    expect(output).toContain('video: gemini-2.5-flash [gemini; fallback]');
    expect(output).toContain('a2a: qwen3:4b [ollama; fallback]');
    expect(output).toMatch(/surface=compagnon/);
    expect(output).toMatch(/hors options explicites/);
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
