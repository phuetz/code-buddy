/**
 * @vitest-environment jsdom
 *
 * Cowork E7, groupe « d » — la galerie de gabarits de l'écran vide d'App Studio
 * (TemplateGallery + miniatures) : titre, recherche, noms et accroches des 18 gabarits
 * (10 intégrés + 8 supplémentaires), étiquettes des miniatures. La recherche porte sur ce que
 * l'utilisateur lit, dans sa langue.
 */
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';

import i18n from '../src/renderer/i18n/config';
import { TemplateGallery } from '../src/renderer/components/template-gallery/TemplateGallery';
import { DEFAULT_TEMPLATES } from '../src/renderer/components/template-gallery/template-kinds';
import { EXTRA_GALLERY_ITEMS } from '../src/renderer/components/studio/template-gallery/template-extra-bridge';
import { expectEnglish as expectEnglishWith, expectFrench as expectFrenchWith, readable } from './helpers/one-language';

const ITEMS = [...DEFAULT_TEMPLATES, ...EXTRA_GALLERY_ITEMS];

/** Ce qui s'affichait en anglais dans l'écran français avant E7 (noms, accroches, chrome). */
const ENGLISH_FORBIDDEN_IN_FR = [
  'Templates', 'Choose what to create', 'Search', 'Web app', 'Landing page', 'Presentation', 'Spreadsheet',
  'Creative portfolio', 'Personal blog', 'Memory game', 'Documentation site', 'No template matches this search.',
  'A complete interface with navigation, panels and workspaces.', 'Select Web app',
];
/** Ce qui s'affichait en français dans l'écran anglais avant E7. */
const FRENCH_FORBIDDEN_IN_EN = ['Mini-maquette', 'Mini-maquette web-app'];

afterEach(cleanup);
afterAll(async () => {
  await i18n.changeLanguage('en');
});

describe.each([
  ['fr', (s: string[]) => expectFrenchWith(s, ENGLISH_FORBIDDEN_IN_FR)],
  ['en', (s: string[]) => expectEnglishWith(s, FRENCH_FORBIDDEN_IN_EN)],
] as Array<[string, (s: string[]) => void]>)('E7 — galerie de gabarits : %s', (lang, expectOneLanguage) => {
  beforeEach(async () => {
    await act(async () => {
      await i18n.changeLanguage(lang);
    });
  });

  it('chrome, 18 gabarits et miniatures sont dans la langue active', () => {
    const view = render(<TemplateGallery items={ITEMS} />);
    expect(view.container.querySelectorAll('button').length).toBe(ITEMS.length);
    expectOneLanguage(readable(view.container));
  });

  it('aucun gabarit : le message vide est dans la langue active', () => {
    const view = render(<TemplateGallery items={ITEMS} />);
    fireEvent.change(view.container.querySelector('input')!, { target: { value: 'zzzzzz-introuvable' } });
    expect(view.container.querySelectorAll('button').length).toBe(0);
    expectOneLanguage(readable(view.container));
  });
});

describe('E7 — galerie de gabarits : la recherche suit la langue lue', () => {
  it('en français, « tableur » trouve le gabarit Spreadsheet ; en anglais, « spreadsheet »', async () => {
    await act(async () => {
      await i18n.changeLanguage('fr');
    });
    const view = render(<TemplateGallery items={ITEMS} />);
    fireEvent.change(view.container.querySelector('input')!, { target: { value: 'tableur' } });
    expect(view.container.querySelectorAll('button').length).toBe(1);
    cleanup();
    await act(async () => {
      await i18n.changeLanguage('en');
    });
    const en = render(<TemplateGallery items={ITEMS} />);
    fireEvent.change(en.container.querySelector('input')!, { target: { value: 'spreadsheet' } });
    expect(en.container.querySelectorAll('button').length).toBe(1);
    expect(screen.getByLabelText('Select Spreadsheet')).toBeTruthy();
  });
});
