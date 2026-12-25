import { describe, expect, it } from 'vitest';
import bundledCapabilities from '../../src/config/data/model-capabilities.json' with { type: 'json' };
import { SUPPORTED_MODELS } from '../../src/config/constants.js';
import { getModelToolConfig } from '../../src/config/model-tools.js';

// platform.claude.com/docs/en/about-claude/models/overview (lu le 2026-11-19) :
// 1 M de contexte et 128 K de sortie pour Fable 5.2, Mythos 5.2/5.1/5,
// Opus 5.5, Sonnet 5.5 et Haiku 5.5.
// GET /v1/models du 2026-10-08 : max_tokens 128000 pour les trois modèles 5.5 ;
// une requête à 128000 est acceptée, 129000 répond 400 (vérifié en réel).
describe('capacités des modèles Claude 5.x', () => {
  it.each([
    'claude-fable-5-2',
    'claude-mythos-5-2',
    'claude-mythos-5-1',
    'claude-mythos-5',
    'claude-opus-5-5',
    'claude-sonnet-5-5',
    'claude-haiku-5-5',
  ])('%s : contexte 1 000 000, sortie 128 000, outils et vision', model => {
    const config = getModelToolConfig(model);
    expect(config.contextWindow).toBe(1_000_000);
    expect(config.maxOutputTokens).toBe(128_000);
    expect(config.supportsToolCalls).toBe(true);
    expect(config.supportsVision).toBe(true);
  });

  it('Haiku 5.5 a sa propre entrée, refuse temperature et ne retombe pas sur claude-*', () => {
    const config = getModelToolConfig('claude-haiku-5-5');
    expect(config.model).toBe('claude-haiku-5-5*');
    expect(config.acceptsTemperature).toBe(false);
  });

  it.each([
    'claude-fable-5*',
    'claude-mythos-5*',
    'claude-opus-5*',
    'claude-sonnet-5*',
    'claude-haiku-5-5*',
    'claude-haiku-5*',
  ])('la ligne %s cite platform.claude.com et la date 2026-11-19 dans sa note', pattern => {
    const entry = bundledCapabilities.find(item => item.model === pattern);
    expect(entry).toBeDefined();
    const noteText = Array.isArray(entry?.note) ? entry.note.join(' ') : String(entry?.note ?? '');
    expect(noteText).toContain('platform.claude.com');
    expect(noteText).toContain('2026-11-19');
    expect(noteText.toLowerCase()).not.toContain('non confirmé');
  });

  it.each(['claude-opus-4-6', 'claude-sonnet-4-5', 'claude-haiku-4-5'])(
    'ne touche pas aux anciennes générations 4.x (%s reste à 200 000)',
    model => {
      expect(getModelToolConfig(model).contextWindow).toBe(200_000);
    },
  );

  it('aligne SUPPORTED_MODELS pour les Claude 5.5 sur 1 000 000 de contexte', () => {
    expect(SUPPORTED_MODELS['claude-opus-5-5'].maxTokens).toBe(1_000_000);
    expect(SUPPORTED_MODELS['claude-sonnet-5-5'].maxTokens).toBe(1_000_000);
    expect(SUPPORTED_MODELS['claude-haiku-5-5'].maxTokens).toBe(1_000_000);
  });
});
