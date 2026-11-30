import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

it('embarque le catalogue de design et son guide dans la distribution npm', () => {
  const npmCli = process.env.npm_execpath;
  if (!npmCli) throw new Error('Run this packaging check through npm test');
  const output = execFileSync(process.execPath, [npmCli, 'pack', '--dry-run', '--ignore-scripts', '--json'], {
    cwd: fileURLToPath(new URL('../../', import.meta.url)), encoding: 'utf8', maxBuffer: 20 * 1024 * 1024,
    // Le parcours du paquet complet a pris 31 à 45 s en recette. Borner aussi npm,
    // car le délai Vitest ne peut pas interrompre cet appel synchrone.
    timeout: 90_000,
  });
  const packages = JSON.parse(output) as Array<{ files: Array<{ path: string }> }>;
  const files = packages[0]?.files.map(file => file.path) ?? [];
  expect(files).toContain('dist/assets/design-systems/catalog.json');
  expect(files).toContain('dist/assets/design-systems/spotify/DESIGN.md');
}, 120_000); // Marge pour le démarrage et les assertions, limitée à ce contrôle.
