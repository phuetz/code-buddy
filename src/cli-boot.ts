#!/usr/bin/env node
/**
 * Thin CLI process entry. `--version` / `-V` print the package version without
 * evaluating the full Commander program. Every other argv shape loads `index.js`.
 */
// First: record operator-only env vars before any .env is loaded (audit 2026-10-21, n° 1).
import './security/operator-env-capture.js';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Runtime floor: end-of-life series (< 22) stop here. The supported minimum is
// engines.node (>=22.23.4): check-node-version.cjs enforces it at install time
// and `buddy doctor` warns on a 22.x below that security patch.
if (Number(process.versions.node.split('.')[0]) < 22) {
  process.stderr.write(`Code Buddy requires Node.js >=22.23.4 (found ${process.versions.node}). Upgrade Node.js, then retry.\n`);
  process.exit(1);
}

const args = process.argv.slice(2);
const isVersionOnly =
  args.length === 1 && (args[0] === '--version' || args[0] === '-V');

if (isVersionOnly) {
  const packageJsonPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
  const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf-8')) as { version: string };
  process.stdout.write(`${packageJson.version}\n`);
} else {
  await import('./index.js');
}
