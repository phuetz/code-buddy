#!/usr/bin/env node
// Inventory manifests actually present on disk, including nested dependencies.
// Does not infer installed packages from a cross-platform lockfile.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const root = resolve(process.argv[2] ?? '.');
const packages = [];
function visitModules(directory) {
  if (!existsSync(directory)) return;
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (entry.name.startsWith('.')) continue;
    const full = join(directory, entry.name);
    if (entry.name.startsWith('@')) {
      visitModules(full);
      continue;
    }
    const manifest = join(full, 'package.json');
    if (!existsSync(manifest)) continue;
    const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
    const license = typeof pkg.license === 'string' ? pkg.license : pkg.license?.type
      ?? pkg.licenses?.map((item) => typeof item === 'string' ? item : item.type).join(' OR ') ?? 'UNKNOWN';
    packages.push({ path: relative(root, full).replaceAll('\\', '/'), name: pkg.name, version: pkg.version, license });
    visitModules(join(full, 'node_modules'));
  }
}
visitModules(join(root, 'node_modules'));
packages.sort((a, b) => a.path.localeCompare(b.path));
const counts = {};
for (const pkg of packages) counts[pkg.license] = (counts[pkg.license] ?? 0) + 1;
console.log(JSON.stringify({ total: packages.length, counts, packages }, null, 2));
