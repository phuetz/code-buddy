/**
 * Refresh the shipped snapshot of the public catalogue models.dev (MIT licence):
 * limits, abilities and prices of the models of the providers we support.
 *
 * Usage: `npx tsx scripts/update-models-catalog.ts [api.json]`
 * Without a file, the public address is read. No key is sent.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { compactPublicCatalog, PUBLIC_CATALOG_URL } from '../src/config/public-model-catalog.js';

const file = process.argv[2];
const source: unknown = file
  ? JSON.parse(readFileSync(file, 'utf8'))
  : await (await fetch(PUBLIC_CATALOG_URL, { signal: AbortSignal.timeout(60_000) })).json();
const catalog = compactPublicCatalog(source, new Date().toISOString());
const rows = Object.entries(catalog.providers).map(([id, models]) =>
  `    ${JSON.stringify(id)}: {\n${Object.entries(models).map(([name, row]) => `      ${JSON.stringify(name)}: ${JSON.stringify(row)}`).join(',\n')}\n    }`);
const { providers, ...head } = catalog;
writeFileSync(
  new URL('../src/config/data/public-model-catalog.json', import.meta.url),
  `${JSON.stringify(head, null, 2).slice(0, -2)},\n  "providers": {\n${rows.join(',\n')}\n  }\n}\n`,
);
process.stdout.write(`${Object.values(providers).reduce((total, models) => total + Object.keys(models).length, 0)} models, ${Object.keys(providers).length} providers\n`);
