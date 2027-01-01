import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import bundled from '../../src/config/data/model-prices.json' with { type: 'json' };
import * as fallbacks from '../../src/config/model-fallbacks.js';
import { MODEL_ALIASES, MODEL_PRICE_DATA, TOML_MODEL_DATA, parseModelPriceData } from '../../src/config/model-price-data.js';

function withPrice(row: Record<string, unknown>): unknown {
  return { ...structuredClone(bundled), prices: { 'modele-x': row } };
}

const valid = {
  inputPerMillion: 1,
  outputPerMillion: 2,
  source: 'https://example.test/pricing',
  checkedAt: '2026-09-29',
  verified: true,
};

describe('données de prix des modèles', () => {
  it('garde pour chaque ligne sa source, sa date de relevé et son statut', () => {
    const rows = Object.values(MODEL_PRICE_DATA);
    expect(rows.length).toBe(Object.keys(bundled.prices).length);
    for (const row of rows) {
      expect(row.source.trim()).not.toBe('');
      expect(row.checkedAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(typeof row.verified).toBe('boolean');
    }
  });

  it('resolves only the requested role, never the whole table', () => {
    const read = vi.spyOn(fallbacks, 'getAnthropicFallbackModel');
    try {
      expect(Object.keys(TOML_MODEL_DATA)).toEqual(Object.keys(bundled.tomlModels));
      expect(MODEL_ALIASES['absent']).toBeUndefined();
      expect(read).not.toHaveBeenCalled();
      expect(MODEL_ALIASES.sonnet).toBeTruthy();
      expect(TOML_MODEL_DATA['claude-opus']?.model_id).toBeTruthy();
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      read.mockRestore();
    }
  });

  it('keeps dynamic TOML roles configurable and static rows as data properties', () => {
    for (const [name, row] of Object.entries(bundled.tomlModels)) {
      const descriptor = Object.getOwnPropertyDescriptor(TOML_MODEL_DATA, name);
      expect(descriptor?.enumerable).toBe(true);
      expect(descriptor?.configurable).toBe(true);
      if ('fallbackRole' in row) expect(descriptor?.get).toBeTypeOf('function');
      else expect(descriptor?.value).toEqual(row);
    }
    const spy = vi.spyOn(TOML_MODEL_DATA, 'claude-opus', 'get');
    try {
      const home = mkdtempSync(join(homedir(), 'price-data-'));
      vi.stubEnv('CODEBUDDY_HOME', home);
      vi.stubEnv('ANTHROPIC_MODEL', 'test-default');
      vi.stubEnv('CODEBUDDY_ANTHROPIC_ARCHITECT_MODEL', 'test-architect');
      vi.stubEnv('CODEBUDDY_ANTHROPIC_LIGHT_MODEL', 'test-light');
      expect(TOML_MODEL_DATA['claude-opus']?.model_id).toBe('test-architect');
      expect(TOML_MODEL_DATA['claude-sonnet']?.model_id).toBe('test-default');
      expect(TOML_MODEL_DATA['claude-haiku']?.model_id).toBe('test-light');
      const models = join(home, '.codebuddy', 'models');
      mkdirSync(models, { recursive: true });
      writeFileSync(join(models, 'fallbacks.json'), JSON.stringify({ roles: { architect: { anthropic: 'from-file' } } }));
      vi.stubEnv('CODEBUDDY_ANTHROPIC_ARCHITECT_MODEL', undefined);
      expect(TOML_MODEL_DATA['claude-opus']?.model_id).toBe('from-file');
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('resolves the existing TOML role aliases without leaking role metadata', () => {
    expect(TOML_MODEL_DATA['claude-opus']?.model_id).toContain('opus');
    expect(TOML_MODEL_DATA['claude-sonnet']?.model_id).toContain('sonnet');
    expect(TOML_MODEL_DATA['claude-haiku']?.model_id).toContain('haiku');
    for (const row of Object.values(TOML_MODEL_DATA)) expect(row).not.toHaveProperty('fallbackRole');
    const invalid = structuredClone(bundled);
    (invalid.tomlModels['claude-opus'] as { fallbackRole: string }).fallbackRole = 'unknown';
    expect(() => parseModelPriceData(invalid)).toThrow(/fallbackRole/);
  });

  it('ne garde pas la note de provenance dans les données exportées', () => {
    expect(parseModelPriceData(bundled)).not.toHaveProperty('note');
  });

  it.each([
    ['un prix négatif', { ...valid, inputPerMillion: -1 }, /inputPerMillion/],
    ['une source vide', { ...valid, source: ' ' }, /source/],
    ['une date mal formée', { ...valid, checkedAt: '29/09/2026' }, /checkedAt/],
    ['un statut absent', { ...valid, verified: undefined }, /verified/],
    ['un champ inconnu', { ...valid, pricePerMillion: 1 }, /pricePerMillion/],
    ['une portée non textuelle', { ...valid, scope: 3 }, /scope/],
  ])('refuse %s', (_case, row, message) => {
    expect(() => parseModelPriceData(withPrice(row))).toThrow(message);
  });

  it.each(['toString', 'valueOf', '__proto__', 'constructor'])('refuse la clé héritée %s', (key) => {
    const row = JSON.parse(JSON.stringify(valid).replace(/}$/, `,"${key}":"x"}`));
    expect(() => parseModelPriceData(withPrice(row))).toThrow(/Unknown model price data field/);
  });

  it('refuse une vitesse, un palier ou une tâche inconnus', () => {
    const data: Record<string, unknown> = structuredClone(bundled);
    data.routerModels = {
      m: { name: 'M', contextWindow: 1, speed: 'warp', capabilities: ['chat'] },
    };
    expect(() => parseModelPriceData(data)).toThrow(/speed/);
    data.routerModels = {
      m: { name: 'M', contextWindow: 1, speed: 'fast', capabilities: ['dance'] },
    };
    expect(() => parseModelPriceData(data)).toThrow(/capabilities/);
    data.routerModels = bundled.routerModels;
    data.optimizationModels = {
      m: {
        tier: 'huge',
        maxTokens: 1,
        supportsVision: false,
        supportsToolUse: true,
        reasoning: 'basic',
      },
    };
    expect(() => parseModelPriceData(data)).toThrow(/tier/);
  });
});

const longContext = {
  thresholdTokens: 100_000, inputPerMillion: 0.5, outputPerMillion: 2.5, cachedInputPerMillion: 0.05,
};

describe('optional long context price schema', () => {
  it('accepts an omitted tier and accepts zero prices with an optional cache rate', () => {
    expect(() => parseModelPriceData(withPrice(valid))).not.toThrow();
    expect(() => parseModelPriceData(withPrice({ ...valid, longContext }))).not.toThrow();
    expect(() => parseModelPriceData(withPrice({ ...valid, longContext: {
      thresholdTokens: 1, inputPerMillion: 0, outputPerMillion: 0,
    } }))).not.toThrow();
  });

  it.each([
    ['thresholdTokens', 0], ['thresholdTokens', -1], ['thresholdTokens', 1.5],
    ['thresholdTokens', Number.MAX_SAFE_INTEGER + 1], ['thresholdTokens', '100000'],
    ['thresholdTokens', undefined], ['inputPerMillion', -1], ['outputPerMillion', NaN],
    ['cachedInputPerMillion', Infinity], ['cachedInputPerMillion', -1], ['unknown', 1],
  ])('rejects invalid nested %s = %s', (field, value) => {
    expect(() => parseModelPriceData(withPrice({ ...valid, longContext: { ...longContext, [field]: value } })))
      .toThrow(new RegExp(`longContext\\.${field}`));
  });

  it.each([null, [], '100000'])('rejects a non-object tier %s', (tier) => {
    expect(() => parseModelPriceData(withPrice({ ...valid, longContext: tier }))).toThrow(/longContext/);
  });
});
