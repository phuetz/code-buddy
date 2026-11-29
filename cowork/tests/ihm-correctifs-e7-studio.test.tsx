/**
 * @vitest-environment jsdom
 *
 * Cowork E7 — recette du 11/10/2026, DEF-03 : les pastilles de suggestion d'App Studio ne
 * sont plus coupées au bord du volet. jsdom ne mesure pas : la coupe réelle est mesurée
 * dans l'aperçu Electron ; ce test verrouille la mise en page qui la supprime.
 */
import React from 'react';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import '../src/renderer/i18n/config';
import { StudioChatPanel } from '../src/renderer/components/studio-iterate/StudioChatPanel';

beforeAll(() => {
  // jsdom n'implémente pas scrollIntoView (défilement automatique du fil).
  Element.prototype.scrollIntoView = function scrollIntoView() {};
});
afterEach(cleanup);

describe('DEF-03 — suggestions d’itération lisibles en entier', () => {
  it('la rangée passe à la ligne au lieu de défiler hors du volet', () => {
    render(<StudioChatPanel messages={[]} suggestions={['Change the theme', 'Add a dark mode', 'Make it responsive']} />);
    const row = screen.getByTestId('studio-chat-suggestions');
    expect(row.className).toMatch(/\bflex-wrap\b/);
    expect(row.className).not.toMatch(/overflow-x-(auto|scroll)/);
    expect(row.getAttribute('role')).toBe('group');
    const pills = Array.from(row.querySelectorAll('button'));
    expect(pills.map((b) => b.textContent)).toEqual(['Change the theme', 'Add a dark mode', 'Make it responsive']);
    for (const pill of pills) {
      expect(pill.className).not.toMatch(/\b(truncate|shrink-0|whitespace-nowrap)\b/);
      expect(pill.className).toMatch(/\bmax-w-full\b/);
    }
  });
});
