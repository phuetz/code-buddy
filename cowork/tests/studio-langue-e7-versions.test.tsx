/**
 * @vitest-environment jsdom
 *
 * Cowork E7 (reprise 1) — les noms de versions automatiques.
 *
 * Les noms de versions sont écrits dans l'historique git du projet, une fois. La contre-revue a montré
 * qu'un écran anglais affichait « Tour : Plan continuation », « Modifications manuelles »,
 * « État de départ » : des phrases françaises persistées. Désormais les versions automatiques portent un
 * identifiant neutre (`auto/…`), traduit au rendu ; les noms déjà enregistrés par les builds précédents
 * sont reconnus ; un nom choisi par l'utilisateur reste tel quel.
 */
import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import i18n from '../src/renderer/i18n/config';
import { StudioVersionsPane } from '../src/renderer/components/studio/StudioVersionsPane';
import {
  TURN_LABEL_KEYS,
  VERSION_BASELINE,
  VERSION_BEFORE_RESTORE,
  VERSION_MANUAL,
  describeVersionLabel,
  encodeTurnVersion,
  parseVersionLabel,
} from '../src/renderer/components/studio/version-labels';
import { expectEnglish as expectEnglishWith, expectFrench as expectFrenchWith, readable } from './helpers/one-language';

const FRENCH_IN_EN = ['Tour', 'Modifications manuelles', 'État de départ', 'Avant restauration', 'Restauration de', 'Suite du plan', 'Génération'];
const ENGLISH_IN_FR = ['Manual changes', 'Starting state', 'Before restore', 'Restore of', 'Turn', 'Plan continuation', 'Generation', 'Technical details'];

const t = (lang: string) => i18n.getFixedT(lang);
const fixture = (id: string, label: string) => ({ id, label, createdAt: 1_700_000_000_000 + Number(id.slice(0, 2)), files: ['index.html'] });

const VERSIONS = [
  fixture('1111111', encodeTurnVersion({ key: 'planContinue' })),
  fixture('2222222', encodeTurnVersion({ key: 'autoFix', attempt: 2 })),
  fixture('3333333', encodeTurnVersion({ text: 'Ajoute un pied de page' })),
  fixture('4444444', VERSION_MANUAL),
  fixture('5555555', VERSION_BASELINE),
  fixture('6666666', VERSION_BEFORE_RESTORE),
  fixture('7777777', 'auto/restore/1111111'),
  // Noms enregistrés par les builds précédents (phrases françaises) :
  fixture('8888888', 'Tour : Suite du plan'),
  fixture('9999999', 'Tour : Correction automatique 3'),
  fixture('aaaaaaa', 'Modifications manuelles'),
  fixture('bbbbbbb', 'État de départ'),
  fixture('ccccccc', 'Avant restauration'),
  fixture('ddddddd', 'Restauration de abcdef0'),
  fixture('eeeeeee', 'Tour : Branche l’API'),
  // Nom choisi par l'utilisateur : intact.
  fixture('fffffff', 'avant la refonte'),
];

function setVersions(list: ReturnType<typeof fixture>[]) {
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    studio: { versions: { list: vi.fn(async () => ({ ok: true as const, data: list })), restore: vi.fn() } },
  };
}

afterEach(cleanup);
afterAll(async () => {
  await i18n.changeLanguage('en');
});

describe('E7 reprise — noms de versions : traduction pure', () => {
  it('chaque nom automatique se traduit dans les trois langues, sans reste de l’autre langue', () => {
    // Hors texte tapé par l'utilisateur (« Ajoute un pied de page », « Branche l’API »), qui est une donnée.
    const automatic = VERSIONS.map((v) => v.label).filter((label) => !/pied de page|Branche|refonte/.test(label));
    expect(automatic.length).toBe(12);
    for (const label of automatic) {
      const en = describeVersionLabel(label, t('en') as never);
      const fr = describeVersionLabel(label, t('fr') as never);
      const zh = describeVersionLabel(label, t('zh') as never);
      expectEnglishWith([en], FRENCH_IN_EN);
      expectFrenchWith([fr], ENGLISH_IN_FR);
      expect(fr, label).not.toBe(en);
      expect(zh, label).not.toBe(en);
    }
  });

  it('les anciens noms français et les nouveaux identifiants donnent la même présentation', () => {
    const same = [
      ['Tour : Suite du plan', encodeTurnVersion({ key: 'planContinue' })],
      ['Tour : Correction automatique 3', encodeTurnVersion({ key: 'autoFix', attempt: 3 })],
      ['Modifications manuelles', VERSION_MANUAL],
      ['État de départ', VERSION_BASELINE],
      ['Avant restauration', VERSION_BEFORE_RESTORE],
      ['Restauration de abcdef0', 'auto/restore/abcdef0'],
    ] as const;
    for (const lang of ['en', 'fr', 'zh']) {
      for (const [legacy, neutral] of same) {
        expect(describeVersionLabel(legacy, t(lang) as never), `${lang}: ${legacy}`).toBe(describeVersionLabel(neutral, t(lang) as never));
      }
    }
  });

  it('un libellé de tour écrit en anglais ou en chinois par le build précédent est reconnu aussi', () => {
    expect(parseVersionLabel('Tour : Plan continuation')).toEqual({ kind: 'turn', turn: { key: 'planContinue' } });
    expect(parseVersionLabel('Tour : Automatic fix 4')).toEqual({ kind: 'turn', turn: { key: 'autoFix', attempt: 4 } });
  });

  it('le texte tapé par l’utilisateur et un nom de version choisi restent intacts', () => {
    expect(describeVersionLabel('auto/turn: Branche l’API', t('en') as never)).toBe('Turn: Branche l’API');
    expect(describeVersionLabel('Tour : Branche l’API', t('fr') as never)).toBe('Tour : Branche l’API');
    expect(describeVersionLabel('avant la refonte', t('en') as never)).toBe('avant la refonte');
    expect(describeVersionLabel('v1', t('zh') as never)).toBe('v1');
  });

  it('chaque clé de libellé de tour existe dans les trois locales', () => {
    for (const lang of ['en', 'fr', 'zh']) {
      const locale = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), `src/renderer/i18n/locales/${lang}.json`), 'utf8')) as { studio: { turnLabels: Record<string, string> } };
      for (const key of TURN_LABEL_KEYS) expect(typeof locale.studio.turnLabels[key], `${lang}:${key}`).toBe('string');
    }
  });

  it('le processus principal écrit des identifiants que l’écran sait lire', () => {
    const service = fs.readFileSync(path.resolve(process.cwd(), 'src/main/studio/studio-versions-service.ts'), 'utf8');
    expect(service).toContain(`'${VERSION_BEFORE_RESTORE}'`);
    expect(service).toContain('`auto/restore/${id.slice(0, 7)}`');
    expect(service).not.toMatch(/commitAll\(root, '(Avant restauration|Restauration de)/);
    expect(parseVersionLabel('auto/restore/1234567')).toEqual({ kind: 'restore', id: '1234567' });
  });

  it('NewShell n’écrit plus aucune phrase dans le nom d’une version', () => {
    const source = fs.readFileSync(path.resolve(process.cwd(), 'src/renderer/components/NewShell.tsx'), 'utf8');
    expect(source).not.toMatch(/takeVersion\(\s*[`'"](Tour|Modifications|État)/);
    expect(source).not.toContain("'Modifications manuelles'");
    expect(source).not.toContain("'État de départ'");
  });
});

describe.each([
  ['fr', (s: string[]) => expectFrenchWith(s, ENGLISH_IN_FR)],
  ['en', (s: string[]) => expectEnglishWith(s, FRENCH_IN_EN)],
] as Array<[string, (s: string[]) => void]>)('E7 reprise — l’onglet Versions en %s', (lang, expectOneLanguage) => {
  beforeEach(async () => {
    await act(async () => {
      await i18n.changeLanguage(lang);
    });
    setVersions(VERSIONS);
  });

  it('affiche les noms automatiques dans la langue active (neufs et déjà enregistrés), les noms de l’utilisateur intacts', async () => {
    const view = render(<StudioVersionsPane cwd="/proj" />);
    await screen.findByTestId('studio-versions');
    await screen.findByText(/avant la refonte/);
    // La demande de l'utilisateur est une donnée : elle peut être dans une autre langue que l'écran.
    const strings = readable(view.container).filter((s) => !/Ajoute un pied de page|Branche l’API|avant la refonte/.test(s));
    expectOneLanguage(strings);
  });

  it('suit un changement de langue sans recharger la liste', async () => {
    const view = render(<StudioVersionsPane cwd="/proj" />);
    await screen.findByText(/avant la refonte/);
    const before = readable(view.container).join('|');
    await act(async () => {
      await i18n.changeLanguage(lang === 'fr' ? 'en' : 'fr');
    });
    expect(readable(view.container).join('|')).not.toBe(before);
  });

  it('une erreur de liste : phrase traduite, message brut du moteur dans « Détails techniques » seulement', async () => {
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      studio: { versions: { list: vi.fn(async () => ({ ok: false as const, error: 'fatal: not a git repository (or any of the parent directories)' })), restore: vi.fn() } },
    };
    const view = render(<StudioVersionsPane cwd="/proj" />);
    const note = await screen.findByTestId('studio-versions-note');
    const details = screen.getByTestId('studio-versions-technical') as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(details.textContent).toContain('fatal: not a git repository (or any of the parent directories)');
    expect(readable(note, ['studio-versions-technical']).join(' ')).not.toContain('not a git repository');
    expectOneLanguage(readable(view.container, ['studio-versions-technical']));
  });
});
