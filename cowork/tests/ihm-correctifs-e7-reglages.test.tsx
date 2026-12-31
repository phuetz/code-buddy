/**
 * @vitest-environment jsdom
 *
 * Cowork E7 — correctifs de la recette du 11/10/2026, écran Réglages. Un bloc par défaut.
 * jsdom ne mesure pas les largeurs : la coupe réelle est mesurée dans l'aperçu Electron
 * (scrollWidth > clientWidth), ces tests verrouillent la structure qui la supprime.
 */
import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../src/renderer/i18n/config';
import { useAppStore } from '../src/renderer/store';
import { SettingsPanel, formatVersionLabel } from '../src/renderer/components/SettingsPanel';

beforeEach(() => {
  window.electronAPI = {
    getVersion: vi.fn(async () => '0.0'),
    config: { get: vi.fn(async () => ({})) },
  } as unknown as Window['electronAPI'];
  useAppStore.setState({ settingsTab: 'control' } as never);
});
afterEach(cleanup);
afterAll(async () => {
  await i18n.changeLanguage('en');
});

describe('DEF-02 — libellés des onglets de Réglages lisibles en entier', () => {
  it.each(['fr', 'en'])('%s : aucun libellé d’onglet n’est coupé, le badge « Démarrer ici » a sa propre ligne', async (lng) => {
    await i18n.changeLanguage(lng);
    await act(async () => render(<SettingsPanel onClose={vi.fn()} />));
    const tab = screen.getByTestId('settings-tab-control');
    const label = tab.querySelector('p');
    for (const p of Array.from(document.querySelectorAll('[data-testid^="settings-tab-"] p.text-sm'))) {
      expect(p.className).not.toMatch(/\btruncate\b/);
    }
    const badge = Array.from(tab.querySelectorAll('span')).find((s) => s.textContent?.includes(i18n.t('settings.startHere')));
    expect(badge).toBeTruthy();
    // Le badge ne partage plus la ligne du libellé.
    expect(badge?.parentElement?.contains(label as Node) && badge?.parentElement !== label?.parentElement).toBe(false);
    expect(badge?.previousElementSibling?.tagName).toBe('P');
    expect(badge?.previousElementSibling).not.toBe(label);
  });
});

describe('DEF-04 — Réglages › Général entièrement dans la langue active', () => {
  const localesDir = path.resolve(process.cwd(), 'src/renderer/i18n/locales');
  const source = fs.readFileSync(path.resolve(process.cwd(), 'src/renderer/components/settings/SettingsGeneral.tsx'), 'utf8');
  const keys = [...new Set([...source.matchAll(/t\(\s*'([a-zA-Z0-9_.]+)'/g)].map((m) => m[1]))];
  const get = (obj: unknown, key: string): unknown =>
    key.split('.').reduce<unknown>((acc, part) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[part] : undefined), obj);

  it.each(['en', 'fr', 'zh'])('%s : chaque clé lue par le composant existe dans la locale', (lng) => {
    const locale = JSON.parse(fs.readFileSync(path.join(localesDir, `${lng}.json`), 'utf8'));
    expect(keys.length).toBeGreaterThan(20);
    expect(keys.filter((key) => typeof get(locale, key) !== 'string')).toEqual([]);
  });

  it('fr : aucun des libellés anglais relevés par la recette ne s’affiche', async () => {
    await i18n.changeLanguage('fr');
    useAppStore.setState({ settingsTab: 'general' } as never);
    await act(async () => render(<SettingsPanel onClose={vi.fn()} />));
    const text = document.body.textContent ?? '';
    for (const english of ['Activity display', 'Compact Worklog', 'Transparent Stream', 'Memory strategy', 'Auto recall', 'Manual only', 'Rolling window', 'Memory Provider']) {
      expect(text).not.toContain(english);
    }
    expect(text).toContain('Stratégie de mémoire');
  });
});

describe('DEF-13 — pied des Réglages', () => {
  it('affiche la version reçue, jamais un « v » seul quand elle manque', async () => {
    await i18n.changeLanguage('fr');
    window.electronAPI = { getVersion: vi.fn(async () => '1.0.0'), config: { get: vi.fn(async () => ({})) } } as unknown as Window['electronAPI'];
    await act(async () => render(<SettingsPanel onClose={vi.fn()} />));
    expect(screen.getByTestId('settings-version').textContent).toBe('v1.0.0');
    cleanup();
    window.electronAPI = { getVersion: vi.fn(async () => ''), config: { get: vi.fn(async () => ({})) } } as unknown as Window['electronAPI'];
    await act(async () => render(<SettingsPanel onClose={vi.fn()} />));
    expect(screen.queryByTestId('settings-version')).toBeNull();
  });

  it('ajoute la révision construite quand elle est connue', () => {
    expect(formatVersionLabel('1.0.0', '8dd5d0f')).toBe('v1.0.0 · 8dd5d0f');
    expect(formatVersionLabel('1.0.0', '')).toBe('v1.0.0');
  });
});
