/**
 * Tours d'itération d'App Studio : édition ciblée, verrous, mode discussion,
 * et bulle de chat qui n'affiche que la demande.
 */
import { describe, expect, it } from 'vitest';

import {
  buildIterationPrompt,
  isPathLocked,
  lockedPathsTouched,
  revertNote,
  toggleLock,
} from '../src/renderer/components/studio/iteration-prompt';
import { sessionToStudioMessages, visibleUserText } from '../src/renderer/components/studio/studio-chat-adapter';
import { implementPlanRequest } from '../src/renderer/components/studio/action-prompts';

describe('buildIterationPrompt', () => {
  // Reprise 7 : en-tête neutre, consignes dans la langue de l'interface, demande après la sentinelle.
  it('mode construire : consigne d’édition ciblée + demande en fin (interface française)', () => {
    const p = buildIterationPrompt('  Ajoute un bouton  ', { lang: 'fr' });
    expect(p.startsWith('[App Studio · build]\n')).toBe(true);
    expect(p).toContain('str_replace');
    expect(p).toContain('ne réécris pas un fichier entier');
    expect(p.endsWith('[App Studio · request]\nAjoute un bouton')).toBe(true);
    expect(p).not.toContain('VERROUILLÉS');
  });

  it('mode construire en anglais : aucune consigne française', () => {
    const p = buildIterationPrompt('Add a button', { lockedFiles: ['a.ts'] });
    expect(p.startsWith('[App Studio · build]\n')).toBe(true);
    expect(p).toContain('TARGETED edits');
    expect(p).toContain('LOCKED files');
    expect(p).not.toMatch(/[àâçéèêëîïôûùœ«»]|\b(le|la|les|des|une|pour|avec|dans)\b/i);
  });

  it('rappelle les fichiers verrouillés', () => {
    const p = buildIterationPrompt('x', { lockedFiles: ['src/theme.css', 'src/api'], lang: 'fr' });
    expect(p).toContain('VERROUILLÉS');
    expect(p).toContain('- src/theme.css\n- src/api');
  });

  it('mode discussion : interdit toute modification et propose un plan, réponse dans la langue de l’interface', () => {
    const p = buildIterationPrompt('Et si on ajoutait un mode sombre ?', { mode: 'discuss', lang: 'fr' });
    expect(p.startsWith('[App Studio · discuss]\n')).toBe(true);
    expect(p).toContain('Ne modifie AUCUN fichier');
    expect(p).toContain('réponds en français');
    expect(p).toContain('plan numéroté');
    expect(p).not.toContain('str_replace');
    const en = buildIterationPrompt('What about a dark mode?', { mode: 'discuss', lang: 'en' });
    expect(en).toContain('reply in English');
    expect(en).not.toContain('français');
    const zh = buildIterationPrompt('深色模式？', { mode: 'discuss', lang: 'zh' });
    expect(zh).toContain('Simplified Chinese');
    expect(zh).not.toContain('reply in English');
  });
});

describe('verrous', () => {
  it('fichier exact ou dossier parent', () => {
    expect(isPathLocked('src/App.tsx', ['src/App.tsx'])).toBe(true);
    expect(isPathLocked('src/api/client.ts', ['src/api'])).toBe(true);
    expect(isPathLocked('src/apiX.ts', ['src/api'])).toBe(false);
    expect(isPathLocked('src\\api\\client.ts', ['./src/api/'])).toBe(true);
  });

  it('lockedPathsTouched ne garde que les chemins verrouillés, triés, sans doublon', () => {
    expect(lockedPathsTouched(['b.ts', 'src/App.tsx', 'src/App.tsx', 'a/x.ts'], ['src/App.tsx', 'a'])).toEqual([
      'a/x.ts',
      'src/App.tsx',
    ]);
    expect(lockedPathsTouched(['x'], [])).toEqual([]);
  });

  it('toggleLock ajoute puis retire', () => {
    const once = toggleLock([], 'src/App.tsx');
    expect(once).toEqual(['src/App.tsx']);
    expect(toggleLock(once, 'src/App.tsx')).toEqual([]);
  });

  it('revertNote', () => {
    expect(revertNote([], 'build')).toBeNull();
    // Reprise 5 : le modèle produit un CAS et ses paramètres ; la phrase est écrite au rendu (build-notes.ts).
    expect(revertNote(['a.ts'], 'build')).toEqual({ kind: 'lockedReverted', files: 'a.ts' });
    expect(revertNote(['a', 'b', 'c', 'd'], 'discuss')).toEqual({ kind: 'discussionReverted', total: 4, files: 'a, b, c…' });
  });
});

describe('bulle de chat', () => {
  it('affiche la demande, pas l’enveloppe', () => {
    expect(visibleUserText(buildIterationPrompt('Ajoute un bouton', { lockedFiles: ['a.ts'] }))).toBe('Ajoute un bouton');
    expect(visibleUserText(buildIterationPrompt('Idée ?', { mode: 'discuss' }))).toBe('💬 Idée ?');
    // « Implémenter le plan » est une consigne fabriquée : la bulle écrit son libellé au rendu, pas ce texte.
    expect(
      visibleUserText(buildIterationPrompt(implementPlanRequest('fr'), { lang: 'fr', action: { key: 'implementPlan' } })),
    ).toBe('');
    expect(visibleUserText('message libre')).toBe('message libre');
    const out = sessionToStudioMessages([
      { id: '1', role: 'user', content: [{ type: 'text', text: buildIterationPrompt('Rends-le bleu') }] },
    ]);
    expect(out).toEqual([{ id: '1', role: 'user', text: 'Rends-le bleu' }]);
  });
});
