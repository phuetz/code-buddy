import { fileURLToPath } from 'node:url';
import { CURATED_FEATURES } from './evolution/feature-map.js';
import { loadFeatureMap } from './feature-map.js';

/** Resolve against the installed package, never the project being inspected. */
export function getFeatureInventory() {
  const file = fileURLToPath(new URL('../../../docs/feature-map.json', import.meta.url));
  const domains = new Map(CURATED_FEATURES.map(area => [area.id, area]));
  return loadFeatureMap(file).features.map(({ id, name, gate, wiring }) => {
    const area = wiring && domains.get(wiring.domain);
    if (!wiring || !area || (gate && !/^CODEBUDDY_[A-Z_]+$/.test(gate))) {
      throw new Error('Invalid installed feature wiring');
    }
    return { id, name, gate, ...wiring, area: area.name };
  });
}
