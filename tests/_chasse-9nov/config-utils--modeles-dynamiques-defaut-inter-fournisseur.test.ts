/**
 * Chasse aux bogues du 2026-11-09 — zone config-utils.
 *
 * Défaut affirmé : avec CODEBUDDY_DYNAMIC_MODELS=true, getProviderDefaultModel(provider)
 * délègue à resolveModelRole('primary', { provider }), qui lit CODEBUDDY_MODEL_PRIMARY puis
 * CODEBUDDY_MODEL AVANT la variable propre au fournisseur, sans vérifier la famille.
 * Le défaut d'Anthropic (ou de Gemini) devient alors l'identifiant d'un autre fournisseur.
 *
 * Comportement attendu (docs/catalogue-modeles.md : « Les replis par surface ne changent pas
 * de fournisseur ») : le défaut d'un fournisseur reste propre à ce fournisseur — sa variable
 * d'environnement, puis la table de replis.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getAnthropicModel,
  getProviderDefaultModel,
  MODEL_DEFAULTS,
} from '../../src/config/model-defaults.js';
import { ModelFailoverChain } from '../../src/agents/model-failover.js';

const PROVIDER_ENV = [
  'CODEBUDDY_MODEL',
  'CODEBUDDY_MODEL_PRIMARY',
  'CODEBUDDY_PROVIDER',
  'CODEBUDDY_PROFILE',
  'ANTHROPIC_MODEL',
  'CLAUDE_MODEL',
  'GEMINI_MODEL',
  'GROK_MODEL',
  'OPENAI_MODEL',
  'GROK_API_KEY',
  'OPENAI_API_KEY',
  'GOOGLE_API_KEY',
  'ANTHROPIC_API_KEY',
];

describe('modèles dynamiques : le défaut d’un fournisseur reste dans sa famille', () => {
  beforeEach(() => {
    for (const name of PROVIDER_ENV) vi.stubEnv(name, '');
  });
  afterEach(() => vi.unstubAllEnvs());

  it('témoin sans mode dynamique : CODEBUDDY_MODEL ne touche pas les défauts Anthropic et Gemini', () => {
    vi.stubEnv('CODEBUDDY_DYNAMIC_MODELS', '');
    vi.stubEnv('CODEBUDDY_MODEL', 'grok-code-fast-1');
    expect(getProviderDefaultModel('anthropic')).toBe(MODEL_DEFAULTS.anthropic);
    expect(getProviderDefaultModel('google')).toBe(MODEL_DEFAULTS.google);
  });

  it('mode dynamique + CODEBUDDY_MODEL=grok-code-fast-1 : Anthropic garde un id Claude', () => {
    vi.stubEnv('CODEBUDDY_DYNAMIC_MODELS', 'true');
    vi.stubEnv('CODEBUDDY_MODEL', 'grok-code-fast-1');
    expect(getProviderDefaultModel('anthropic')).toBe(MODEL_DEFAULTS.anthropic);
    expect(getAnthropicModel()).toBe(MODEL_DEFAULTS.anthropic);
  });

  it('mode dynamique + CODEBUDDY_MODEL=grok-code-fast-1 : Gemini garde un id Gemini', () => {
    vi.stubEnv('CODEBUDDY_DYNAMIC_MODELS', 'true');
    vi.stubEnv('CODEBUDDY_MODEL', 'grok-code-fast-1');
    expect(getProviderDefaultModel('google')).toBe(MODEL_DEFAULTS.google);
  });

  it('câblage : le maillon Anthropic de la chaîne de secours ne part pas avec un id Grok', () => {
    vi.stubEnv('CODEBUDDY_DYNAMIC_MODELS', 'true');
    vi.stubEnv('CODEBUDDY_MODEL', 'grok-code-fast-1');
    vi.stubEnv('ANTHROPIC_API_KEY', 'cle-factice-de-test');
    const claude = ModelFailoverChain.fromEnvironment().getStatus().find(entry => entry.provider === 'claude');
    expect(claude?.model).toBe(MODEL_DEFAULTS.anthropic);
  });

  it('mode dynamique : CLAUDE_MODEL reste lu quand ANTHROPIC_MODEL est absent', () => {
    vi.stubEnv('CODEBUDDY_DYNAMIC_MODELS', 'true');
    vi.stubEnv('CLAUDE_MODEL', 'claude-haiku-5-5');
    expect(getProviderDefaultModel('anthropic')).toBe('claude-haiku-5-5');
  });
});
