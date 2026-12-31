/**
 * @vitest-environment jsdom
 *
 * Cowork E7, groupe « b » — « une seule langue par écran » pour le compositeur d'App Studio :
 * StudioComposer (gabarit, dossier, piles, style, assets, variables, suggestions),
 * DesignSystemGallery (galerie des 150 styles) et PromptEnhancer (suggestions d'amélioration).
 *
 * Chaque composant est rendu en FRANÇAIS puis en ANGLAIS, dans les états que les props rendent
 * atteignables. Les listes interdites reprennent les phrases EXACTES qui s'affichaient avant la
 * correction (anglais dans un écran `fr`, français dans un écran `en`), ce qui rend le test rouge
 * sur l'ancien code. Sont lus le texte ET `title` / `aria-label` / `placeholder` / `alt`.
 *
 * Le catalogue des 150 styles (noms de marques, catégories, accroches en anglais) est une donnée,
 * pas de l'interface : ses chaînes sont retirées de la lecture, et le test vérifie qu'elles
 * existent bien à l'écran (pour que ce retrait ne cache pas un composant vide).
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import React from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import i18n from '../src/renderer/i18n/config';
import { StudioComposer, type TemplateCard } from '../src/renderer/components/studio/StudioComposer';
import { DesignSystemGallery } from '../src/renderer/components/studio/DesignSystemGallery';
import { PromptEnhancer } from '../src/renderer/components/studio/PromptEnhancer';
import { enhancePrompt } from '../src/renderer/components/studio/prompt-enhance-model';
import { DESIGN_SYSTEMS } from '../src/renderer/components/studio/design-systems-catalog';
import { GENERATION_STACKS } from '../src/renderer/components/studio/generation-stacks';
import { expectEnglish as expectEnglishWith, expectFrench as expectFrenchWith, readable } from './helpers/one-language';

/** Ce qui s'affichait en anglais dans un écran français avant E7. */
const ENGLISH_FORBIDDEN_IN_FR = [
  'React + TypeScript (bare)', 'Node CLI', 'React + Tailwind Studio',
  // compositeur
  'Template', 'Destination folder', 'Generate from a template (fast, no AI)', 'Generate with AI',
  'The agent generates a custom, branded app', 'Style: none (neutral)',
  'Browse the 150 styles with preview', 'Browse the styles',
  'Pick a brand style', 'Missing required variables', 'Planned root',
  'projectName', 'binName', 'safe + approved',
  'a React todo app', 'an Express CRUD API', 'a landing page', 'an Expo mobile app',
  // piles
  'Static web', 'Pure HTML/CSS/JS', 'React/TypeScript SPA', 'Vue 3/TypeScript SPA',
  'Installable mobile web app', 'Native mobile app via Expo',
  // amélioration du prompt
  'Enhance the prompt', 'Specify the stack', 'Add a style', 'Detail the main features',
  'Describe a concrete app', 'Name the key features', 'Specify the style',
  'The prompt is already precise',
  // galerie
  'Search a style', 'None (neutral)', 'Generation with no imposed branding',
];

/** Ce qui s'affichait en français dans un écran anglais avant E7. */
const FRENCH_FORBIDDEN_IN_EN = [
  'Type d\'application (stack)', 'Style de design', 'Nom du projet', 'Nom du binaire',
  'Assets visuels validés', 'sélectionné(s)', 'Galerie des styles de design', 'Fermer',
];

// Seuls les NOMS de marques du catalogue (Airbnb, The Verge, Together AI…) sont hors lecture : ils sont
// retirés des chaînes lues. Catégories et accroches, elles, sont de l'interface : traduites et contrôlées
// (E7 reprise 1 : la galerie française montrait « Travel marketplace. Warm coral accent… »).
const BRAND_NAMES = DESIGN_SYSTEMS.map((s) => s.name).sort((x, y) => y.length - x.length);
const withoutCatalog = (strings: string[]): string[] =>
  strings.map((s) => BRAND_NAMES.reduce((acc, name) => acc.split(name).join(' '), s)).filter((s) => s.trim() !== '');

const expectFrench = (strings: string[]): void => expectFrenchWith(withoutCatalog(strings), ENGLISH_FORBIDDEN_IN_FR);
const expectEnglish = (strings: string[]): void => expectEnglishWith(withoutCatalog(strings), FRENCH_FORBIDDEN_IN_EN);

// Les cartes réelles du processus principal (cowork/src/main/studio/scaffold-service.ts) : en anglais.
const TEMPLATES: TemplateCard[] = [
  { id: 'react-tailwind', label: 'React + Tailwind Studio', description: 'Styled Vite app with tokens, reusable components, and light/dark themes.' },
  { id: 'react-ts', label: 'React + TypeScript (bare)', description: 'Minimal Vite web app with React and TypeScript.' },
  { id: 'express-api', label: 'Express API', description: 'Node/Express API with a TypeScript structure.' },
  { id: 'node-cli', label: 'Node CLI', description: 'Node.js TypeScript CLI ready to compile.' },
  { id: 'expo-rn', label: 'Expo / React Native', description: 'Mobile app with tabs, list/detail, light/dark theme, and sample network fetch.' },
];

const noop = () => undefined;
const composer = (over: Partial<React.ComponentProps<typeof StudioComposer>> = {}) => (
  <StudioComposer templates={TEMPLATES} onScaffold={noop} onGenerateWithAI={noop} onPrompt={noop} workingDir="/tmp/projets" {...over} />
);

const promptBox = (container: HTMLElement) => container.querySelector('textarea') as HTMLTextAreaElement;

beforeEach(() => {
  (window as unknown as { electronAPI: unknown }).electronAPI = {};
});
afterEach(cleanup);
afterAll(async () => {
  await i18n.changeLanguage('en');
});

const LANGS: Array<['fr' | 'en', (strings: string[]) => void]> = [
  ['fr', expectFrench],
  ['en', expectEnglish],
];

describe.each(LANGS)('E7 groupe b — une seule langue : %s', (lang, expectOneLanguage) => {
  beforeEach(async () => {
    await act(async () => {
      await i18n.changeLanguage(lang);
    });
  });

  it('le compositeur vide (gabarit, dossier, piles, style, variables, suggestions) est dans la langue active', () => {
    const view = render(composer());
    const strings = readable(view.container);
    expectOneLanguage(strings);
    // Le garde-fou ne cache pas un écran vide : les deux boutons, les 5 piles et les 4 puces y sont.
    expect(view.container.querySelectorAll('[data-testid="stack-picker"] option')).toHaveLength(GENERATION_STACKS.length);
    expect(view.container.querySelectorAll('button').length).toBeGreaterThanOrEqual(6);
    expect(strings.length).toBeGreaterThan(15);
  });

  it('le compositeur sans génération par IA, occupé, est dans la langue active', () => {
    const { container } = render(composer({ onGenerateWithAI: undefined, busy: true }));
    expectOneLanguage(readable(container));
  });

  it('le compositeur avec une demande (amélioration proposée, racine prévue) est dans la langue active', () => {
    const { container } = render(composer());
    fireEvent.change(promptBox(container), { target: { value: 'quelque chose' } });
    expect(container.querySelector('[data-testid="prompt-enhancer"]')).toBeTruthy();
    expectOneLanguage(readable(container));
  });

  it('le compositeur en mode outil en ligne de commande (nom du binaire) est dans la langue active', () => {
    const { container } = render(composer());
    fireEvent.change(promptBox(container), { target: { value: 'a command line tool to rename photos' } });
    expect(container.querySelector('input[placeholder]:not([placeholder=""])')).toBeTruthy();
    // La demande de l'utilisateur reste telle qu'il l'a écrite.
    expectOneLanguage(readable(container).filter((text) => !text.includes('a command line tool')));
    expect(container.querySelectorAll('input').length).toBeGreaterThanOrEqual(4); // dossier, nom, binaire, description
  });

  it('le compositeur avec un style choisi et des assets visuels est dans la langue active', async () => {
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      creativeAssets: {
        list: () =>
          Promise.resolve({ ok: true, assets: [{ id: 'a1', name: 'logo.png', url: 'file:///logo.png', source: 'studio' }] }),
      },
    };
    const { container } = render(composer());
    await waitFor(() => expect(container.querySelector('[data-testid="studio-creative-assets"]')).toBeTruthy());
    const designSelect = Array.from(container.querySelectorAll('select')).at(-1)!; // gabarit, pile, puis style
    fireEvent.change(designSelect, { target: { value: 'airbnb' } });
    const strings = readable(container);
    // Le style choisi est bien à l'écran (donnée de catalogue, non traduite).
    expect(strings.some((s) => s.startsWith('Airbnb — '))).toBe(true);
    expectOneLanguage(strings);
  });

  it('la galerie des styles (ouverte, sans sélection puis avec un style, sans résultat) est dans la langue active', () => {
    const { container, rerender } = render(<DesignSystemGallery open onSelect={noop} onClose={noop} />);
    expect(screen.getByRole('dialog')).toBeTruthy();
    let strings = readable(container);
    expect(strings.filter((s) => BRAND_NAMES.includes(s)).length).toBe(DESIGN_SYSTEMS.length); // les 150 cartes sont là
    expectOneLanguage(strings);

    rerender(<DesignSystemGallery open selectedId="airbnb" onSelect={noop} onClose={noop} />);
    expectOneLanguage(readable(container));

    fireEvent.change(container.querySelector('input')!, { target: { value: 'zzzzzzzz' } });
    strings = readable(container);
    expect(strings.join('')).toContain(`0/${DESIGN_SYSTEMS.length}`);
    expectOneLanguage(strings);
  });

  it('l’amélioration du prompt (vide, vague, précis) est dans la langue active', () => {
    const { t } = i18n;
    for (const prompt of ['', 'un truc', 'une todo app en React avec thème sombre']) {
      const enhancement = enhancePrompt(prompt, t);
      const { container, unmount } = render(
        <PromptEnhancer suggestions={enhancement.suggestions} enriched={enhancement.enriched} onApply={noop} />,
      );
      expectOneLanguage(readable(container));
      expect(container.querySelectorAll('li').length).toBeGreaterThan(0);
      unmount();
    }
  });
});

describe('E7 groupe b — comportement conservé', () => {
  beforeEach(async () => {
    await act(async () => {
      await i18n.changeLanguage('fr');
    });
  });

  it('en français, « Améliorer la description » insère des ajouts français dans la zone de saisie', () => {
    const { container } = render(composer());
    fireEvent.change(promptBox(container), { target: { value: 'quelque chose' } });
    fireEvent.click(screen.getByRole('button', { name: 'Améliorer la description' }));
    const value = promptBox(container).value;
    expect(value).toContain('quelque chose');
    expect(value).toContain('avec React + Vite');
    expect(value).not.toMatch(/in React|with a polished|clearly separated/);
  });

  it('une puce de suggestion remplit la demande dans la langue active et choisit le bon gabarit', () => {
    const onPrompt = vi.fn();
    const { container } = render(composer({ onPrompt }));
    fireEvent.click(screen.getByRole('button', { name: 'une application mobile Expo' }));
    expect(promptBox(container).value).toBe('une application mobile Expo');
    expect(onPrompt).toHaveBeenLastCalledWith('une application mobile Expo');
    expect((container.querySelector('select') as HTMLSelectElement).value).toBe('expo-rn'); // « mobile » reconnu en français
  });

  it('le bouton Gabarit et le bouton IA appellent leurs rappels avec le dossier et la pile', () => {
    const onScaffold = vi.fn();
    const onGenerateWithAI = vi.fn();
    const { container } = render(composer({ onScaffold, onGenerateWithAI }));
    fireEvent.change(promptBox(container), { target: { value: 'une page d’accueil' } });
    fireEvent.click(screen.getByRole('button', { name: 'Gabarit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Générer avec l’IA' }));
    expect(onScaffold).toHaveBeenCalledTimes(1);
    expect(onScaffold.mock.calls[0]![0]).toMatchObject({ prompt: 'une page d’accueil', stack: 'static' });
    expect(onGenerateWithAI).toHaveBeenCalledTimes(1);
    expect(onGenerateWithAI.mock.calls[0]![0]).toMatchObject({ targetDir: '/tmp/projets/une-page-d-accueil' });
  });

  it('la galerie choisit un style puis se ferme ; « Fermer » ferme sans choisir', () => {
    const onSelect = vi.fn();
    const onClose = vi.fn();
    render(<DesignSystemGallery open onSelect={onSelect} onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: 'Fermer' }));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Aucun (neutre)'));
    expect(onSelect).toHaveBeenCalledWith('');
    expect(onClose).toHaveBeenCalledTimes(2);
    // `getByRole` calcule le nom accessible des 150 cartes : 2 s seul, plus de 5 s dans la suite complète.
  }, 30_000);

  it('sans traducteur, enhancePrompt garde les textes anglais d’origine', () => {
    expect(enhancePrompt('un truc').suggestions).toContain('Specify the stack (React + Vite)');
    expect(enhancePrompt('un truc').enriched).toContain('in React + Vite');
  });
});

describe('E7 reprise — le catalogue des styles est traduit, pas seulement exclu', () => {
  const lookup = (node: unknown, key: string): unknown =>
    key.split('.').reduce<unknown>((n, part) => (n && typeof n === 'object' ? (n as Record<string, unknown>)[part] : undefined), node);
  const readLocale = (lang: string): unknown =>
    JSON.parse(readFileSync(path.resolve(process.cwd(), `src/renderer/i18n/locales/${lang}.json`), 'utf8'));

  it('chacune des 150 accroches et des 22 catégories existe en en, fr et zh ; en = le texte du catalogue', () => {
    const categories = [...new Set(DESIGN_SYSTEMS.map((s) => s.category))];
    expect(DESIGN_SYSTEMS.length).toBe(150);
    expect(categories.length).toBe(22);
    const missing: string[] = [];
    for (const lang of ['en', 'fr', 'zh']) {
      const locale = readLocale(lang);
      for (const s of DESIGN_SYSTEMS) {
        const value = lookup(locale, `studio.designGallery.taglines.${s.id}`);
        if (typeof value !== 'string' || !value.trim()) missing.push(`${lang}:${s.id}`);
        if (lang === 'en' && value !== s.tagline) missing.push(`en≠catalogue:${s.id}`);
        if (lang !== 'en' && value === s.tagline) missing.push(`${lang}=anglais:${s.id}`);
      }
      for (const c of categories) {
        const slug = c.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        const value = lookup(locale, `studio.designGallery.categories.${slug}`);
        if (typeof value !== 'string' || !value.trim()) missing.push(`${lang}:cat:${slug}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('en français, aucune des 150 accroches affichées n’est celle du catalogue anglais', async () => {
    await act(async () => {
      await i18n.changeLanguage('fr');
    });
    const view = render(<DesignSystemGallery open onSelect={noop} onClose={noop} />);
    const strings = readable(view.container);
    const english = DESIGN_SYSTEMS.filter((s) => strings.some((x) => x === s.tagline || x === s.category));
    expect(english.map((s) => s.id)).toEqual([]);
  });
});
