/**
 * @vitest-environment jsdom
 *
 * Cowork E7 — recette du 11/10/2026, DEF-05 : dans l'interface anglaise, la carte Maison de
 * l'Accueil restait entièrement en français (« Calendrier officiel · network · à l'instant »,
 * « Le temps peut rester vraiment libre », « Présence inconnue »).
 */
import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import i18n from '../src/renderer/i18n/config';
import { MaisonCard } from '../src/renderer/components/home/MaisonCard';
import type { MaisonSnapshot } from '../src/renderer/components/home/maison-types';

afterEach(cleanup);
afterAll(async () => {
  await i18n.changeLanguage('en');
});

const NOW = new Date('2026-10-11T10:00:00.000Z').getTime();
// Ce que le processus principal envoie (maison-ipc.ts) : codes structurés + textes français de repli.
const SNAPSHOT: MaisonSnapshot = {
  day: { kind: 'weekend' },
  presence: { state: 'unknown', detailCode: 'none-recent', detail: 'Aucune présence récente confirmée' },
  mode: 'normal',
  provenance: { kind: 'calendar', basis: 'calendar', source: 'network', label: 'Calendrier officiel · network', observedAt: NOW - 10_000 },
  nextMeal: null,
};
const handlers = { onModeChange: vi.fn(), onSilenceChange: vi.fn(), onStartCooking: vi.fn(), onGuestsChange: vi.fn(), onRefresh: vi.fn() };
const FRENCH_SEEN_BY_RECETTE = ['Calendrier officiel', 'à l’instant', 'Le temps peut rester', 'Présence inconnue', 'Aucune présence récente', 'Type de journée', 'Prochain repas', 'Cuisiner', 'Invités', 'Changer'];

async function renderCard(lng: string) {
  await i18n.changeLanguage(lng);
  await act(async () => render(<MaisonCard snapshot={SNAPSHOT} status="ready" now={NOW} {...handlers} />));
  const card = screen.getByTestId('maison-card');
  const attrs = Array.from(card.querySelectorAll('[aria-label],[title]')).map((el) => `${el.getAttribute('aria-label') ?? ''} ${el.getAttribute('title') ?? ''}`);
  return `${card.textContent ?? ''} ${attrs.join(' ')}`;
}

describe('DEF-05 — carte Maison dans la langue active', () => {
  it('en : aucune des chaînes françaises relevées, ni aucun caractère accentué', async () => {
    const text = await renderCard('en');
    for (const french of FRENCH_SEEN_BY_RECETTE) expect(text).not.toContain(french);
    expect(text).not.toMatch(/[àâçéèêëîïôûùœ’]/i);
    expect(text).toContain('Official calendar · network · just now');
    expect(text).toContain('Your time can stay truly free');
    expect(text).toContain('Presence unknown');
    expect(text).toContain('No recent presence confirmed');
  });

  it('fr : le texte français est inchangé', async () => {
    const text = await renderCard('fr');
    expect(text).toContain('Calendrier officiel · network · à l’instant');
    expect(text).toContain('Le temps peut rester vraiment libre');
    expect(text).toContain('Présence inconnue');
    expect(text).toContain('Aucune présence récente confirmée');
  });

  it('zh : titre et provenance traduits', async () => {
    const text = await renderCard('zh');
    expect(text).toContain('官方日历 · network · 刚刚');
    expect(text).not.toContain('Calendrier officiel');
  });

  it('chaque clé maison.* lue par le modèle et la carte existe en en, fr et zh', () => {
    const dir = path.resolve(process.cwd(), 'src/renderer/i18n/locales');
    const locales = Object.fromEntries(['en', 'fr', 'zh'].map((l) => [l, JSON.parse(fs.readFileSync(path.join(dir, `${l}.json`), 'utf8'))]));
    const src = ['maison-model.ts', 'MaisonCard.tsx', 'MaisonHomeCard.tsx']
      .map((f) => fs.readFileSync(path.resolve(process.cwd(), 'src/renderer/components/home', f), 'utf8')).join('\n');
    const literal = [...src.matchAll(/\b(?:tm|tr)\(\s*'(maison\.[\w.-]+)'/g)].map((m) => m[1]);
    // Clés construites : préfixes dynamiques × valeurs des unions du contrat partagé.
    const dynamic = [
      ...['workday', 'weekend', 'holiday', 'unknown'].flatMap((k) => [`maison.day.${k}.label`, `maison.day.${k}.detail`]),
      ...['present', 'away', 'unknown'].flatMap((k) => [`maison.presence.${k}.label`, `maison.presence.${k}.detail`]),
      ...['normal', 'free-day', 'focus', 'rest', 'cooking', 'guests', 'away', 'silent', 'unknown'].flatMap((k) => [`maison.mode.${k}.label`, `maison.mode.${k}.detail`]),
      ...['manual', 'calendar', 'presence', 'companion', 'sensor', 'derived', 'unknown'].map((k) => `maison.source.${k}`),
      ...['manual', 'leftovers', 'recipe', 'calendar', 'unknown'].map((k) => `maison.mealOrigin.${k}`),
      ...['confirmed-masked', 'camera', 'camera-confidence', 'unidentified', 'none-recent'].map((k) => `maison.presence.details.${k}`),
      ...['silent', 'cooking', 'guests', 'rest', 'focus', 'away', 'free', 'pending', 'calm'].flatMap((k) => [`maison.headline.${k}.title`, `maison.headline.${k}.summary`]),
    ];
    const get = (obj: unknown, key: string): unknown =>
      key.split('.').reduce<unknown>((acc, part) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[part] : undefined), obj);
    const keys = [...new Set([...literal, ...dynamic])];
    expect(keys.length).toBeGreaterThan(140);
    for (const [lng, locale] of Object.entries(locales)) {
      expect(keys.filter((key) => typeof get(locale, key) !== 'string'), lng).toEqual([]);
    }
  });
});
