/**
 * @vitest-environment jsdom
 *
 * Cowork 2.4, étape E7 — reprise 3 : chaque drapeau `show*` du store est classé.
 *
 * La navigation ferme `NAVIGATION_CLOSES` et conserve `NAVIGATION_KEEPS` (chacun avec sa raison).
 * Ce test énumère l'état RÉEL du store : un panneau ajouté demain sans être classé fait échouer la
 * suite, au lieu d'échapper en silence à la règle « une navigation montre la destination ».
 */
import { describe, expect, it } from 'vitest';
import { useAppStore } from '../src/renderer/store';
import { NAVIGATION_CLOSES, NAVIGATION_KEEPS, closeOverlaysPatch } from '../src/renderer/store/navigation-overlays';

const storeFlags = Object.entries(useAppStore.getState())
  .filter(([key, value]) => key.startsWith('show') && typeof value === 'boolean')
  .map(([key]) => key)
  .sort();

describe('E7 reprise 3 — classification des surcouches', () => {
  it('le store expose bien des drapeaux show* (le filtre ne tourne pas à vide)', () => {
    expect(storeFlags.length).toBeGreaterThan(40);
    expect(storeFlags).toContain('showSettings');
  });

  it('chaque drapeau show* du store est soit fermé par la navigation, soit conservé avec une raison', () => {
    const classified = new Set<string>([...NAVIGATION_CLOSES, ...Object.keys(NAVIGATION_KEEPS)]);
    expect(storeFlags.filter((flag) => !classified.has(flag)), 'drapeaux non classés').toEqual([]);
  });

  it('aucun drapeau n’est à la fois fermé et conservé, et chaque conservation a une raison', () => {
    expect(NAVIGATION_CLOSES.filter((flag) => flag in NAVIGATION_KEEPS)).toEqual([]);
    for (const [flag, reason] of Object.entries(NAVIGATION_KEEPS)) expect(reason.length, flag).toBeGreaterThan(20);
  });

  it('les listes ne citent aucun drapeau absent du store (pas de nom périmé)', () => {
    const known = new Set(storeFlags);
    expect([...NAVIGATION_CLOSES, ...Object.keys(NAVIGATION_KEEPS)].filter((flag) => !known.has(flag))).toEqual([]);
  });

  it('closeOverlaysPatch ne ferme que ce qui est ouvert et respecte `keep`', () => {
    expect(closeOverlaysPatch({ showSettings: true, showKanban: false, showFlightPlan: true })).toEqual({ showSettings: false });
    expect(closeOverlaysPatch({ showSettings: true, showKanban: true }, ['showSettings'])).toEqual({ showKanban: false });
  });
});
