/** @vitest-environment jsdom */
import React from 'react';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import i18n from '../src/renderer/i18n/config';
import { useAppStore } from '../src/renderer/store';
import { SettingsPanel } from '../src/renderer/components/SettingsPanel';

afterEach(cleanup);
it('E5 : Réglages → Voix ouvre encore l’enrôlement du visage', async () => {
  await i18n.changeLanguage('fr');
  window.electronAPI = { presence: { list: vi.fn(async () => []) } } as unknown as Window['electronAPI'];
  useAppStore.setState({ settingsTab: 'audio', showEnrollmentDialog: false });
  await act(async () => render(<SettingsPanel onClose={vi.fn()} />));
  fireEvent.click(screen.getByRole('button', { name: /Enregistrer un visage/i }));
  expect(useAppStore.getState().showEnrollmentDialog).toBe(true);
});

it('E5 : Réglages → Avancé conserve le presse-papiers et les détails du moteur', async () => {
  await i18n.changeLanguage('fr');
  window.electronAPI = {
    config: { get: vi.fn(async () => ({})) },
    runner: { status: vi.fn(async () => ({ runner: 'engine', engineReady: true, bootError: null })) },
    clipboard: { status: vi.fn(async () => ({ monitoring: false })) },
  } as unknown as Window['electronAPI'];
  useAppStore.setState({ settingsTab: 'coreEngine' });
  await act(async () => render(<SettingsPanel onClose={vi.fn()} />));
  fireEvent.click(screen.getByTestId('runner-badge'));
  expect(screen.getByRole('dialog')).toBeTruthy();
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: i18n.t('common.close') }));
  fireEvent.click(screen.getByTestId('clipboard-summary-button'));
  expect(screen.getByRole('dialog').textContent).toContain(i18n.t('clipboardSummary.title'));
});
