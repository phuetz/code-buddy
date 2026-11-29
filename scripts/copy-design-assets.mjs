import { cpSync, existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = join(root, 'assets', 'design-systems');
if (!existsSync(join(source, 'catalog.json'))) throw new Error('Missing bundled design catalog');
const target = join(root, 'dist', 'assets', 'design-systems');
mkdirSync(target, { recursive: true });
cpSync(source, target, { recursive: true });
process.stdout.write('copy-design-assets: assets/design-systems → dist/assets/design-systems\n');
