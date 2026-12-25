import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Specifier of the first static import, i.e. the first module ESM evaluates. */
function firstImport(relativePath: string): string | undefined {
  const source = readFileSync(path.join(repoRoot, relativePath), 'utf8');
  return /^import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/m.exec(source)?.[1];
}

// CLAUDE.md : la capture opérateur reste le premier import des points
// d'entrée qui chargent l'environnement (contre-revue Neon du 19/11).
describe('operator env capture import order', () => {
  it.each(['src/cli-boot.ts', 'src/index.ts'])('%s evaluates the capture before any other module', (entry) => {
    expect(firstImport(entry)).toBe('./security/operator-env-capture.js');
  });
});
