/**
 * Chasse aux bugs 2026-11-09 — zone flotte-mcp-plugins.
 *
 * redactSecrets() est le garde-fou des persistances mémoire. Un bloc .env
 * dont une ligne porte une clé reconnue (sk-…) ne doit pas laisser les
 * autres lignes en clair : le résultat doit être au moins aussi masqué que
 * celui d'un bloc sans clé reconnaissable.
 */
import { describe, expect, it } from 'vitest';
import { redactSecrets } from '../../src/fleet/privacy-lint.js';

describe('redactSecrets — bloc .env contenant une clé reconnue', () => {
  it('masque un bloc .env sans clé reconnaissable (témoin)', () => {
    const out = redactSecrets('FOO_KEY=abc\nDB_PASSWORD=hunter2');
    expect(out).not.toContain('hunter2');
  });

  it('masque aussi les lignes suivantes quand la première ligne porte un sk-…', () => {
    const out = redactSecrets('OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwxyz\nDB_PASSWORD=hunter2');
    expect(out).not.toContain('sk-abcdefghijklmnopqrstuvwxyz');
    expect(out).not.toContain('hunter2');
  });
});
