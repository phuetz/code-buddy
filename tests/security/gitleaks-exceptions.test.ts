import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import fixtures from './gitleaks-fixtures.json' with { type: 'json' };

const root = new URL('../../', import.meta.url);
function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

// The published tree leaves out whole working directories (scripts/public-tree-exclusions.json).
const examined = fixtures.filter((entry) => existsSync(new URL('.', new URL(entry.file, root))));

describe('exceptions gitleaks limitées aux témoins examinés', () => {
  it('n’exclut que les empreintes documentées, sans doublon ni document privé', () => {
    const actual = readFileSync(new URL('.gitleaksignore', root), 'utf8')
      .split(/\r?\n/u).filter((line) => line && !line.startsWith('#'));
    expect(actual).toEqual(fixtures.map((entry) => entry.fingerprint));
    expect(new Set(actual).size).toBe(actual.length);
    expect(new Set(fixtures.map((entry) => entry.reason)).size).toBe(fixtures.length);
    for (const entry of fixtures) {
      expect(entry.file).not.toMatch(/^docs\//u);
      expect(entry.reason.length).toBeGreaterThan(30);
    }
  });

  it.each(examined)('verrouille les octets examinés : $fingerprint', (entry) => {
    const lines = readFileSync(fileURLToPath(new URL(entry.file, root)), 'utf8').split(/\r?\n/u);
    const excerpt = lines.slice(entry.startLine - 1, entry.endLine).join('\n');
    expect(digest(excerpt), 'Toute modification de la zone exemptée exige une nouvelle qualification').toBe(entry.sha256);
  });
});
