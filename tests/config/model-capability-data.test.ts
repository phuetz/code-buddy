import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import bundled from '../../src/config/data/model-capabilities.json' with { type: 'json' };
import {
  loadModelCapabilityData,
  parseModelCapabilityEntries,
} from '../../src/config/model-capability-data.js';
import { getModelToolConfig, resetModelToolConfigData } from '../../src/config/model-tools.js';
import { logger } from '../../src/utils/logger.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

const directories: string[] = [];

function homeWithOverlay(content?: string): string {
  const home = makeTmpDir('capacites-modeles-');
  directories.push(home);
  if (content !== undefined) {
    mkdirSync(join(home, '.codebuddy', 'models'), { recursive: true });
    writeFileSync(join(home, '.codebuddy', 'models', 'model-capabilities.json'), content);
  }
  return home;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  resetModelToolConfigData();
  for (const directory of directories.splice(0)) removeTestDir(directory);
});

describe('données de capacités des modèles', () => {
  it('valide séparément la fenêtre ChatGPT abonnement sans modifier celle de l’API', () => {
    expect(parseModelCapabilityEntries([
      { model: 'test', contextWindow: 1_050_000, chatGptContextWindow: 372_000 },
    ], 'test')).toEqual([
      { model: 'test', contextWindow: 1_050_000, chatGptContextWindow: 372_000 },
    ]);
    for (const invalid of [0, -1, 1.5, '372000']) {
      expect(() => parseModelCapabilityEntries([
        { model: 'test', chatGptContextWindow: invalid },
      ], 'test')).toThrow(/chatGptContextWindow/);
    }
  });
  it('charge la table livrée sans les notes de provenance', () => {
    const table = loadModelCapabilityData({ HOME: homeWithOverlay() });
    expect(table).toHaveLength(bundled.length);
    expect(table.some((entry) => 'note' in entry)).toBe(false);
    expect(table).toEqual(bundled.map(({ note: _note, ...entry }) => entry));
  });

  it('fusionne champ par champ une surcharge sur un motif existant, à sa place', () => {
    const home = homeWithOverlay('[{ "model": "kimi-k3*", "contextWindow": 500000 }]');
    const table = loadModelCapabilityData({ HOME: home });
    const index = bundled.findIndex((entry) => entry.model === 'kimi-k3*');
    expect(table[index]).toEqual({ ...table[index], model: 'kimi-k3*', contextWindow: 500000 });
    expect(table[index]?.maxOutputTokens).toBe(bundled[index]?.maxOutputTokens);
    expect(table).toHaveLength(bundled.length);
  });

  it('place un nouveau motif devant la table pour qu’il l’emporte', () => {
    const home = homeWithOverlay(
      '[{ "model": "kimi-k3-mini*", "contextWindow": 64000, "note": "essai" }]'
    );
    const table = loadModelCapabilityData({ HOME: home });
    expect(table[0]).toEqual({ model: 'kimi-k3-mini*', contextWindow: 64000 });
    expect(table).toHaveLength(bundled.length + 1);
  });

  it('fusionne deux entrées pour un nouveau motif', () => {
    const home = homeWithOverlay('[{"model":"nouveau*","contextWindow":128000},{"model":"NOUVEAU*","maxOutputTokens":16384}]');
    expect(loadModelCapabilityData({ HOME: home })[0]).toEqual({ model: 'nouveau*', contextWindow: 128000, maxOutputTokens: 16384 });
  });

  it('préfère CODEBUDDY_HOME à HOME', () => {
    const home = homeWithOverlay('[{ "model": "kimi-k3*", "contextWindow": 400000 }]');
    const other = homeWithOverlay();
    const index = bundled.findIndex((entry) => entry.model === 'kimi-k3*');
    expect(
      loadModelCapabilityData({ CODEBUDDY_HOME: home, HOME: other })[index]?.contextWindow
    ).toBe(400000);
  });

  it.each([
    ['du JSON illisible', '[{'],
    ['un fichier de zéro octet', ''],
    ['une clé héritée', '[{"model":"gpt-4o*","toString":"x"}]'],
    ['un objet au lieu d’une liste', '{ "model": "kimi-k3*" }'],
    ['une clé inconnue', '[{ "model": "kimi-k3*", "contextWindo": 1 }]'],
    ['un type faux', '[{ "model": "kimi-k3*", "contextWindow": "1M" }]'],
    ['un format de patch inconnu', '[{ "model": "kimi-k3*", "patchFormat": "diff" }]'],
    ['une force inconnue', '[{ "model": "kimi-k3*", "strengths": ["magic"] }]'],
    ['un motif vide', '[{ "model": " ", "contextWindow": 1 }]'],
  ])('ignore toute la surcharge et avertit une fois pour %s', (_case, content) => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const home = homeWithOverlay(content);
    const table = loadModelCapabilityData({ HOME: home });
    expect(table).toEqual(loadModelCapabilityData({ HOME: homeWithOverlay() }));
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain(
      join(home, '.codebuddy', 'models', 'model-capabilities.json')
    );
  });

  it('refuse une entrée livrée invalide', () => {
    expect(parseModelCapabilityEntries([
      { model: 'x', supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
    ], 'livré')).toEqual([
      { model: 'x', supportedReasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] },
    ]);
    expect(() =>
      parseModelCapabilityEntries([{ model: 'x', supportedReasoningEfforts: ['low', 'bogus'] }], 'livré')
    ).toThrow(/supportedReasoningEfforts/);
    expect(parseModelCapabilityEntries([{ model: 'x', acceptsTemperature: false }], 'livré')).toEqual([
      { model: 'x', acceptsTemperature: false },
    ]);
    expect(() => parseModelCapabilityEntries([{ model: 'x', acceptsTemperature: 'false' }], 'livré'))
      .toThrow(/acceptsTemperature/);
    expect(() =>
      parseModelCapabilityEntries([{ model: 'x', maxOutputTokens: 0 }], 'livré')
    ).toThrow(/maxOutputTokens/);
    expect(() => parseModelCapabilityEntries([{ model: 'x', maxToolRounds: -1 }], 'livré')).toThrow(
      /maxToolRounds/
    );
    expect(parseModelCapabilityEntries([{ model: 'x', maxToolRounds: 0 }], 'livré')).toEqual([
      { model: 'x', maxToolRounds: 0 },
    ]);
    expect(() => parseModelCapabilityEntries([{ contextWindow: 1 }], 'livré')).toThrow(/model/);
    expect(
      parseModelCapabilityEntries([{ model: 'x', enabledTools: null, note: ['a'] }], 'livré')
    ).toEqual([{ model: 'x', enabledTools: null }]);
  });

  it('applique la surcharge utilisateur à la résolution des capacités', () => {
    expect(getModelToolConfig('moonshotai/kimi-k3').contextWindow).toBe(1048576);
    const home = homeWithOverlay('[{ "model": "kimi-k3*", "contextWindow": 300000 }]');
    vi.stubEnv('CODEBUDDY_HOME', home);
    resetModelToolConfigData();
    expect(getModelToolConfig('moonshotai/kimi-k3').contextWindow).toBe(300000);
    rmSync(join(home, '.codebuddy', 'models', 'model-capabilities.json'));
    resetModelToolConfigData();
    expect(getModelToolConfig('moonshotai/kimi-k3').contextWindow).toBe(1048576);
  });
});
