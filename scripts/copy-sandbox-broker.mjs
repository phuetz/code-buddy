#!/usr/bin/env node
/**
 * tsc emits JavaScript only. The protected-create broker is loaded from
 * import.meta.url of the compiled sandbox module, so the built tree needs
 * the Python file beside dist/sandbox/os-sandbox.js.
 */
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = join(root, 'src', 'sandbox', 'protected-create-broker.py');
const destinationDir = join(root, 'dist', 'sandbox');
mkdirSync(destinationDir, { recursive: true });
copyFileSync(source, join(destinationDir, 'protected-create-broker.py'));
process.stdout.write('copy-sandbox-broker: src/sandbox/protected-create-broker.py → dist/sandbox/\n');
