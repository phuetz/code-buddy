/**
 * @vitest-environment jsdom
 *
 * Cowork E7 (reprise 3) — l'onglet Secrets d'App Studio.
 *
 * La contre-revue a monté le vrai `StudioSecretsPane` sur le vrai `ProjectSecretsService` (projet et
 * stockage jetables) et constaté : (1) un nom invalide affiche `nom de variable invalide (lettres,
 * chiffres, _)` — une phrase française du service — dans l'écran anglais ; (2) la confirmation
 * d'enregistrement garde la langue du moment de l'enregistrement après une bascule, dans les deux sens.
 *
 * Ici le service renvoie un CODE stable (en plus de son message technique) ; l'écran retient un cas et
 * traduit au rendu ; le message du service, libre, va dans « Détails techniques ».
 */
import React from 'react';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';

import i18n from '../src/renderer/i18n/config';
import { ProjectSecretsService } from '../src/main/studio/project-secrets-service';
import { StudioSecretsPane } from '../src/renderer/components/studio/StudioSecretsPane';
import { expectEnglish as expectEnglishWith, expectFrench as expectFrenchWith, readable } from './helpers/one-language';

const TECHNICAL = 'studio-secrets-technical';
const FRENCH_IN_EN = ['nom de variable invalide', 'lettres, chiffres', 'enregistré', 'redémarrez', 'valeur trop courte', 'valeur vide'];
const ENGLISH_IN_FR = ['invalid', 'saved', 'restart the preview', 'too short', 'empty value'];

let base: string;
let root: string;
let service: ProjectSecretsService;

/** Pont réel : l'écran parle au vrai service, comme le fait l'IPC du processus principal. */
const pending: Array<Promise<unknown>> = [];
const track = <T,>(promise: Promise<T>): Promise<T> => {
  pending.push(promise);
  return promise;
};
/** Attend les appels du service en vol (pas de délai fixe : la charge de la machine ne compte pas). */
const settled = async () => {
  await act(async () => {
    await Promise.all(pending.splice(0));
    await Promise.resolve();
  });
};

function installApi() {
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    studio: {
      secrets: {
        list: (cwd: string) => track(service.list(cwd)),
        set: (cwd: string, key: string, value: string) => track(service.set(cwd, key, value)),
        remove: (cwd: string, key: string) => track(service.remove(cwd, key)),
      },
    },
  };
}

const switchTo = async (lang: string) => {
  await act(async () => {
    await i18n.changeLanguage(lang);
  });
};

/** Monte le volet et attend la liste initiale : son résultat efface une erreur affichée avant lui. */
async function mount() {
  const view = render(<StudioSecretsPane cwd={root} />);
  await settled();
  return view;
}

async function save(key: string, value: string) {
  fireEvent.change(screen.getByTestId('studio-secret-key'), { target: { value: key } });
  fireEvent.change(screen.getByTestId('studio-secret-value'), { target: { value } });
  await act(async () => {
    fireEvent.click(screen.getByTestId('studio-secret-save'));
  });
  await settled();
}

beforeEach(() => {
  base = mkdtempSync(path.join(os.tmpdir(), 'e7-secrets-'));
  root = path.join(base, 'projet');
  mkdirSync(root, { recursive: true });
  service = new ProjectSecretsService({ storeDir: path.join(base, 'store'), trustedRoots: () => [base] });
  installApi();
});
afterEach(() => {
  cleanup();
  rmSync(base, { recursive: true, force: true });
});
afterAll(async () => {
  await i18n.changeLanguage('en');
});

describe.each([
  ['fr', (s: string[]) => expectFrenchWith(s, ENGLISH_IN_FR)],
  ['en', (s: string[]) => expectEnglishWith(s, FRENCH_IN_EN)],
] as Array<[string, (s: string[]) => void]>)('E7 reprise 3 — refus du service Secrets en %s', (lang, expectOneLanguage) => {
  beforeEach(async () => {
    await switchTo(lang);
  });

  it.each([
    ['nom invalide', 'BAD-KEY', 'valeur-de-demonstration'],
    ['valeur trop courte', 'DEMO_KEY', 'abc'],
  ])('%s (vrai ProjectSecretsService) : une phrase dans la langue active, message du service dans les détails', async (_name, key, value) => {
    const view = await mount();
    await save(key, value);
    const details = (await screen.findByTestId(TECHNICAL)) as HTMLDetailsElement;
    expect(details.open).toBe(false);
    expect(details.textContent).toMatch(/nom de variable invalide|valeur trop courte/);
    expectOneLanguage(readable(view.container, [TECHNICAL]));
  });
});

describe('E7 reprise 3 — la confirmation d’enregistrement suit un changement de langue', () => {
  it.each([
    ['fr', 'en'],
    ['en', 'fr'],
  ] as const)('enregistrée en %s, relue en %s, sans nouvel enregistrement', async (from, to) => {
    await switchTo(from);
    const view = await mount();
    await save('DEMO_KEY', 'valeur-de-demonstration');
    expect(screen.getByTestId('studio-secret-list').textContent).toContain('DEMO_KEY');
    const before = view.container.textContent;
    const calls = (await service.list(root)) as { ok: true; data: unknown[] };
    await switchTo(to);
    const after = view.container.textContent;
    expect(after).not.toBe(before);
    expect(calls.data).toHaveLength(1); // un seul enregistrement : aucune relance à la bascule
    const strings = readable(view.container);
    (to === 'fr' ? expectFrenchWith : expectEnglishWith)(strings, to === 'fr' ? ENGLISH_IN_FR : FRENCH_IN_EN);
    expect(strings.join(' ')).toContain('DEMO_KEY');
  });

  it('une erreur déjà affichée suit aussi la bascule, détails intacts', async () => {
    await switchTo('fr');
    const view = await mount();
    await save('BAD-KEY', 'valeur-de-demonstration');
    const before = view.container.textContent;
    await switchTo('en');
    expect(view.container.textContent).not.toBe(before);
    expectEnglishWith(readable(view.container, [TECHNICAL]), FRENCH_IN_EN);
    expect(screen.getByTestId(TECHNICAL).textContent).toContain('nom de variable invalide (lettres, chiffres, _)');
  });
});

describe('E7 reprise 3 — le service écrit des codes stables', () => {
  it('chaque refus porte un code, en plus du message technique', async () => {
    expect(await service.set(root, 'BAD-KEY', 'valeur-de-demonstration')).toMatchObject({ ok: false, code: 'invalid-name', error: 'nom de variable invalide (lettres, chiffres, _)' });
    expect(await service.set(root, 'DEMO_KEY', '')).toMatchObject({ ok: false, code: 'empty-value' });
    expect(await service.set(root, 'DEMO_KEY', 'abc')).toMatchObject({ ok: false, code: 'value-too-short', min: 4 });
    expect(await service.set(root, 'DEMO_KEY', 'a\nb-longue')).toMatchObject({ ok: false, code: 'value-refused' });
    expect(await service.remove(root, 'BAD-KEY')).toMatchObject({ ok: false, code: 'invalid-name' });
    expect(await service.set(root, 'DEMO_KEY', 'valeur-de-demonstration')).toMatchObject({ ok: true });
  });
});
