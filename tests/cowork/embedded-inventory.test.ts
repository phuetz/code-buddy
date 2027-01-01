import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { parse } from 'yaml';
import { loadFeatureMap } from '../../src/agent/self-improvement/feature-map.js';

it('ships the feature map next to the embedded engine on every Cowork platform', () => {
  const config = parse(readFileSync('cowork/electron-builder.yml', 'utf8'));
  for (const platform of ['win', 'mac', 'linux']) {
    const resources = [...(config.extraResources ?? []), ...config[platform].extraResources];
    const engine = resources.find(item => item.from === '.bundle-resources/core-runtime/dist');
    // feature-inventory.js resolves its data from its own location, outside app.asar.
    const target = path.posix.join(engine.to, 'agent/self-improvement', '../../../docs/feature-map.json');
    const map = resources.find(item => item.to === target);
    expect(map, platform).toMatchObject({ from: '../docs/feature-map.json' });
    expect(loadFeatureMap(path.resolve('cowork', map.from)).features.length).toBeGreaterThan(0);
  }
});
