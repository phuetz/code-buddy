/**
 * Chasse aux bogues 2026-11-09 — zone ui-conversation.
 *
 * Défaut annoncé : findTables ne suit pas les barrières ``` ; un tableau
 * d'exemple placé DANS un bloc de code est extrait, splitContent coupe le
 * bloc en deux, et marked lit ensuite chaque moitié comme un bloc de code
 * non fermé : le texte qui suit la barrière fermante s'affiche en code.
 *
 * Ce test affirme le comportement CORRECT ; il doit échouer sur le code actuel.
 */
import { describe, it, expect } from 'vitest';
import { marked } from 'marked';
import { splitContent } from '../../src/ui/utils/markdown-renderer.js';

const CONTENT = 'Voici un exemple :\n```md\n| a | b |\n|---|---|\n| 1 | 2 |\n```\nFin.';

describe('splitContent — tableau à l’intérieur d’un bloc de code', () => {
  it('laisse le bloc de code intact : un seul segment texte', () => {
    const segments = splitContent(CONTENT, false);
    expect(segments).toEqual([{ type: 'text', content: CONTENT }]);
  });

  it('« Fin. » reste du texte normal une fois les segments passés à marked', () => {
    const segments = splitContent(CONTENT, false);
    const textSegments = segments.filter((s) => s.type === 'text');
    const codeTokensWithFin = textSegments
      .flatMap((s) => marked.lexer(s.content))
      .filter((t) => t.type === 'code' && t.raw.includes('Fin.'))
      .map((t) => t.raw);
    expect(codeTokensWithFin).toEqual([]);
  });
});
