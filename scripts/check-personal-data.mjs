#!/usr/bin/env node
/**
 * Garde données personnelles sur l’archive HEAD, branchée dans `npm run validate`.
 * Hors de `npm test` : le balayage Pillow/ffprobe ne rallonge pas la suite Vitest.
 *
 *   npm run check:personal-data
 *   npm run check:personal-data -- --root /chemin --revision HEAD
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./scan-personal-data.py', import.meta.url));
const repo = fileURLToPath(new URL('..', import.meta.url));
const extra = process.argv.slice(2);
const args = [script, '--ocr', ...extra];
if (!extra.includes('--root')) args.push('--root', repo);

const result = spawnSync('python3', args, { stdio: 'inherit' });
if (result.error) {
  console.error(result.error.message);
  process.exit(1);
}
process.exit(result.status ?? 1);
