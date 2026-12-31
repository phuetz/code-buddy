/**
 * Chasse aux bugs du 2026-11-09 — zone config-utils.
 *
 * `getModelStrengths()` doit dériver 'long-context' de la fenêtre EFFECTIVE
 * (celle que renvoie `getModelToolConfig()` : découverte + CODEBUDDY_MAX_CONTEXT),
 * pas de la fenêtre déclarée dans la table. Sinon l'inventaire de flotte publie
 * à la fois `contextWindow: 20000` et la force 'long-context'.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cacheRuntimeModelContextWindow,
  findModelToolConfig,
  getModelStrengths,
  getModelToolConfig,
  resetModelStrengthsCache,
  resetModelToolConfigData,
  resetRuntimeModelContextCache,
} from '../../src/config/model-tools.js';

beforeEach(() => {
  vi.stubEnv('CODEBUDDY_MAX_CONTEXT', '');
  resetModelToolConfigData();
  resetRuntimeModelContextCache();
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetRuntimeModelContextCache();
  resetModelToolConfigData();
});

describe('getModelStrengths suit la fenêtre effective', () => {
  it("retire 'long-context' quand le catalogue découvert sert moins de 128k (motif de famille)", () => {
    // Préconditions : le motif de famille déclare une grande fenêtre…
    expect(findModelToolConfig('moonshotai/kimi-k3')?.contextWindow ?? 0).toBeGreaterThanOrEqual(128_000);
    expect(getModelStrengths('moonshotai/kimi-k3')).toContain('long-context');

    // …mais le catalogue de la passerelle publie 20 000 pour ce modèle précis.
    cacheRuntimeModelContextWindow('moonshotai/kimi-k3', 20_000, 'catalog');
    expect(getModelToolConfig('moonshotai/kimi-k3').contextWindow).toBe(20_000);

    expect(getModelStrengths('moonshotai/kimi-k3')).not.toContain('long-context');
  });

  it("retire 'long-context' quand un runtime local sert moins de 128k (motif nominatif)", () => {
    expect(findModelToolConfig('qwen3.8:27b')?.contextWindow ?? 0).toBeGreaterThanOrEqual(128_000);

    cacheRuntimeModelContextWindow('qwen3.8:27b', 32_768);
    expect(getModelToolConfig('qwen3.8:27b').contextWindow).toBe(32_768);

    expect(getModelStrengths('qwen3.8:27b')).not.toContain('long-context');
  });

  it("retire 'long-context' quand CODEBUDDY_MAX_CONTEXT plafonne sous 128k", () => {
    expect(findModelToolConfig('claude-opus-4-6')?.contextWindow ?? 0).toBeGreaterThanOrEqual(128_000);

    vi.stubEnv('CODEBUDDY_MAX_CONTEXT', '16000');
    resetModelStrengthsCache(); // on teste la dérivation, pas la péremption du mémo
    expect(getModelToolConfig('claude-opus-4-6').contextWindow).toBe(16_000);

    expect(getModelStrengths('claude-opus-4-6')).not.toContain('long-context');
  });
});
