/**
 * Chasse aux bugs 2026-11-09 — agent-specialise.
 *
 * Défaut affirmé : un patch de gabarit (TemplateRepairEngine.applyTemplate)
 * porte comme newCode TOUT le contexte (extrait ligne-3..ligne+3), mais
 * déclare startLine/endLine = la seule ligne fautive. RepairEngine.applyPatch
 * remplace alors UNE ligne par le bloc entier : les lignes voisines sont
 * dupliquées, et la réparation est annoncée réussie (pas de testExecutor).
 *
 * Ce test affirme le comportement CORRECT : seule la ligne 5 change et le
 * fichier garde ses 9 lignes.
 */
import path from 'path';
import { describe, it, expect } from 'vitest';
import { createRepairEngine } from '../../src/agent/repair/repair-engine.js';

describe('RepairEngine + gabarit : le patch ne duplique pas le contexte', () => {
  it('ne remplace que la ligne fautive et garde le nombre de lignes du fichier', async () => {
    const file = path.join(path.sep, 'proj', 'src', 'a.js');
    const original = [
      'function render(items) {',
      '  const a = 1;',
      '  const b = 2;',
      '  const c = 3;',
      '  return items.map((x) => x * 2);',
      '}',
      'const d = 4;',
      'const e = 5;',
      'module.exports = { render };',
    ].join('\n');

    const files = new Map<string, string>([[file, original]]);
    const writes: Array<{ path: string; content: string }> = [];

    const engine = createRepairEngine({ useLLM: false });
    engine.setExecutors({
      fileReader: async (p: string) => {
        const content = files.get(p);
        if (content === undefined) throw new Error(`ENOENT ${p}`);
        return content;
      },
      fileWriter: async (p: string, content: string) => {
        writes.push({ path: p, content });
        files.set(p, content);
      },
    });

    const errorOutput =
      "TypeError: Cannot read properties of undefined (reading 'map')\n" +
      `    at render (${file}:5:16)`;

    const results = await engine.repair(errorOutput);

    // Préconditions : le moteur a bien localisé la ligne 5 et écrit un patch.
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]?.fault.location.startLine).toBe(5);
    expect(writes.length).toBeGreaterThan(0);

    const repaired = files.get(file) ?? '';
    const expected = original
      .split('\n')
      .map((line, i) => (i === 4 ? '  return items?.map((x) => x * 2);' : line))
      .join('\n');

    // Comportement correct : 9 lignes, seule la ligne 5 modifiée.
    expect(repaired.split('\n')).toHaveLength(9);
    expect(repaired).toBe(expected);
  });
});
