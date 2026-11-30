/**
 * Cowork E7 (reprise 5) — les modèles de notes produisent un CAS, la phrase est écrite au rendu.
 * Chaque cas, chaque langue, et les trois locales ont les clés.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import i18n from '../src/renderer/i18n/config';
import { MAX_FIX_ATTEMPTS, autoFixNote } from '../src/renderer/components/studio/auto-build-model';
import { describeBuildNote } from '../src/renderer/components/studio/build-notes';
import { revertNote } from '../src/renderer/components/studio/iteration-prompt';
import { expectEnglish, expectFrench } from './helpers/one-language';

const t = (lang: string) => i18n.getFixedT(lang) as never;
const ENGLISH_IN_FR = ['Fixing', 'attempt', 'Locked file', 'restored', 'Discussion mode', 'reverted'];
const FRENCH_IN_EN = ['Correction en cours', 'tentative', 'verrouillé', 'remis en l’état', 'Mode discussion', 'annulée'];

describe('E7 reprise 5 — modèles de notes : un cas et des paramètres, jamais une phrase', () => {
  it('autoFixNote, revertNote : aucun texte dans le modèle', () => {
    expect(autoFixNote(null)).toBeNull();
    expect(autoFixNote(2)).toEqual({ kind: 'autoFix', attempt: 2, max: MAX_FIX_ATTEMPTS });
    expect(revertNote([], 'build')).toBeNull();
    expect(revertNote(['a.ts'], 'build')).toEqual({ kind: 'lockedReverted', files: 'a.ts' });
    expect(revertNote(['a', 'b', 'c', 'd'], 'discuss')).toEqual({ kind: 'discussionReverted', total: 4, files: 'a, b, c…' });
    for (const note of [autoFixNote(1), revertNote(['a'], 'build'), revertNote(['a'], 'discuss')]) {
      expect(JSON.stringify(note)).not.toMatch(/Fixing|verrouill|Mode discussion/);
    }
  });

  it.each([
    ['correction automatique', autoFixNote(2)],
    ['fichiers verrouillés', revertNote(['index.html'], 'build')],
    ['mode discussion', revertNote(['a', 'b'], 'discuss')],
  ] as const)('%s : phrase dans chaque langue, paramètres repris, rien de l’autre langue', (_name, note) => {
    const fr = describeBuildNote(note, t('fr'));
    const en = describeBuildNote(note, t('en'));
    const zh = describeBuildNote(note, t('zh'));
    expect(new Set([fr, en, zh]).size).toBe(3);
    expectFrench([fr!], ENGLISH_IN_FR);
    expectEnglish([en!], FRENCH_IN_EN);
    for (const text of [fr!, en!, zh!]) expect(text).not.toContain('{{');
    const params = note!.kind === 'autoFix' ? ['2', String(MAX_FIX_ATTEMPTS)] : note!.kind === 'lockedReverted' ? ['index.html'] : ['2', 'a, b'];
    for (const p of params) for (const text of [fr!, en!, zh!]) expect(text).toContain(p);
  });

  it('pas de note : rien à afficher', () => {
    expect(describeBuildNote(null, t('fr'))).toBeNull();
  });

  it('les trois clés existent en en, fr et zh', () => {
    for (const lang of ['en', 'fr', 'zh']) {
      const locale = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), `src/renderer/i18n/locales/${lang}.json`), 'utf8')) as {
        studio: { buildNote: Record<string, string> };
      };
      for (const key of ['autoFix', 'lockedReverted', 'discussionReverted']) expect(typeof locale.studio.buildNote[key], `${lang}:${key}`).toBe('string');
    }
  });
});
