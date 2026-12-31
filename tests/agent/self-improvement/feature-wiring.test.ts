import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';
import { generateCatalog } from '../../../src/catalog/generate.js';
import { getFeatureInventory } from '../../../src/agent/self-improvement/feature-inventory.js';
import { loadFeatureMap } from '../../../src/agent/self-improvement/feature-map.js';
import { CURATED_FEATURES } from '../../../src/agent/self-improvement/evolution/feature-map.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));

function calls(file: string): Set<string> {
  const tree = ts.createSourceFile(file, readFileSync(path.join(root, file), 'utf8'), ts.ScriptTarget.Latest);
  const names = new Set<string>();
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      if (ts.isIdentifier(expr)) names.add(expr.text);
      if (ts.isPropertyAccessExpression(expr)) names.add(expr.name.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return names;
}

it('links every shipped feature to a domain and live catalog entries or actual calls', () => {
  const map = loadFeatureMap(path.join(root, 'docs/feature-map.json'));
  expect(getFeatureInventory().map(f => f.id)).toEqual(map.features.map(f => f.id));
  const ids = new Set(generateCatalog(root).entries.map(entry => entry.id));
  const domains = new Set(CURATED_FEATURES.map(area => area.id));
  const files = new Map<string, Set<string>>();
  for (const feature of map.features) {
    const { wiring, id, gate } = feature;
    expect(wiring?.entries.length, id).toBeGreaterThan(0);
    expect(domains.has(wiring!.domain), id).toBe(true);
    expect(feature.offByDefault, id).toBe(Boolean(gate));
    if (gate) {
      expect(gate).toMatch(/^CODEBUDDY_[A-Z_]+$/);
      const source = readFileSync(path.join(root, wiring!.gateSource!), 'utf8');
      expect(source, id).toContain(gate);
      for (const flag of wiring!.requires ?? []) {
        expect(readFileSync(path.join(root, 'src/server/index.ts'), 'utf8'), id).toContain(flag);
      }
    }
    for (const entry of wiring!.entries) {
      if (!entry.startsWith('auto:')) {
        expect(ids.has(entry), id + ' ' + entry).toBe(true);
        continue;
      }
      const [, file, name] = entry.split(':');
      if (!files.has(file!)) files.set(file!, calls(file!));
      expect(files.get(file!)!.has(name!), id + ' ' + entry).toBe(true);
    }
  }
}, 60_000);
