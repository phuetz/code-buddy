#!/usr/bin/env node
/**
 * Run the available TypeScript compiler on this workspace.
 *
 * Prefers the native TypeScript 7 compiler (`typescript7`, a devDependency of
 * the monorepo root). `npm prune --production` removes it and then re-runs this
 * package's `prepare`: the build falls back to the CLI that the `typescript`
 * package itself declares in its manifest (`tsc6` for @typescript/typescript6,
 * `tsc` for typescript 5.x), as `tsc` from that package did before.
 */
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);

/** [package, accepted bin names] in order of preference. */
const CANDIDATES = [
  ['typescript7', ['tsc']],
  ['typescript', ['tsc', 'tsc6']],
];

function findCompiler() {
  for (const [pkg, names] of CANDIDATES) {
    let manifestPath;
    try {
      manifestPath = require.resolve(`${pkg}/package.json`);
    } catch {
      continue;
    }
    const manifest = require(manifestPath);
    const bins = typeof manifest.bin === 'string' ? { tsc: manifest.bin } : manifest.bin ?? {};
    for (const name of names) {
      if (bins[name]) {
        return { pkg, version: manifest.version, cli: path.join(path.dirname(manifestPath), bins[name]) };
      }
    }
  }
  return undefined;
}

const compiler = findCompiler();
if (!compiler) {
  console.error('companion-core: no TypeScript compiler found (typescript7 or typescript)');
  process.exit(1);
}
if (compiler.pkg !== 'typescript7') {
  console.error(`companion-core: typescript7 absent, compiling with ${compiler.pkg} ${compiler.version}`);
}
const result = spawnSync(process.execPath, [compiler.cli, ...process.argv.slice(2)], { stdio: 'inherit' });
if (result.error) {
  console.error(`companion-core: ${result.error.message}`);
  process.exit(1);
}
process.exit(result.status ?? 1);
