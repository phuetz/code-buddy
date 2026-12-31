/** @vitest-environment jsdom */
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import i18n from '../src/renderer/i18n/config';
import { useAppStore } from '../src/renderer/store';
import { ModelChip } from '../src/renderer/components/composer/ModelChip';
import { ModeSegment, SessionModeSegment } from '../src/renderer/components/composer/ModeSegment';

const switchModel = vi.fn();
const updateSettings = vi.fn();
beforeEach(async () => {
  await i18n.changeLanguage('fr');
  window.electronAPI = {
    model: { switch: switchModel.mockResolvedValue(true), capabilities: vi.fn(async (model: string) => ({ supportsVision: model === 'gpt-4o' })) },
    config: { listModels: vi.fn(async () => [{ id: 'o3-mini', name: 'o3-mini' }, { id: 'gpt-4o', name: 'GPT-4o' }]) },
    session: { updateSettings: updateSettings.mockResolvedValue(true) },
    permission: { setMode: vi.fn().mockResolvedValue(true) },
  } as unknown as Window['electronAPI'];
  useAppStore.setState({ sessions: [], activeSessionId: null, permissionMode: 'default', appConfig: { provider: 'openai', model: 'o3-mini' } as never });
});
afterEach(cleanup);

async function chooseVisionModel() {
  fireEvent.click(screen.getByTestId('model-chip'));
  fireEvent.click(await screen.findByRole('button', { name: 'GPT-4o' }));
}
describe('E4 composer components', () => {
  it('calls electronAPI.model.switch and updates the default only after success', async () => {
    render(<ModelChip />);
    await chooseVisionModel();
    await waitFor(() => expect(useAppStore.getState().appConfig?.model).toBe('gpt-4o'));
    expect(switchModel).toHaveBeenCalledWith('gpt-4o');
  });
  it('uses the existing cloud presets when local-only model discovery returns nothing', async () => {
    window.electronAPI.config.listModels = vi.fn(async () => []);
    window.electronAPI.config.getPresets = vi.fn(async () => ({ openai: { models: [{ id: 'gpt-4o', name: 'GPT-4o' }] } })) as never;
    render(<ModelChip />);
    await chooseVisionModel();
    await waitFor(() => expect(switchModel).toHaveBeenCalledWith('gpt-4o'));
    expect(window.electronAPI.config.getPresets).toHaveBeenCalledTimes(1);
  });
  it('persists the active session model and leaves another session untouched', async () => {
    useAppStore.setState({ activeSessionId: 'a', sessions: [{ id: 'a', model: 'o3-mini' }, { id: 'b', model: 'o3-mini' }] as never });
    render(<ModelChip />);
    await chooseVisionModel();
    await waitFor(() => expect(useAppStore.getState().sessions[0].model).toBe('gpt-4o'));
    expect(updateSettings).toHaveBeenCalledWith('a', { model: 'gpt-4o' });
    expect(useAppStore.getState().sessions[1].model).toBe('o3-mini');
  });
  it('keeps the current model and shows a translated error if the bridge refuses', async () => {
    switchModel.mockResolvedValue(false);
    render(<ModelChip />);
    await chooseVisionModel();
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'Le modèle n’a pas pu être changé. Réessayez.');
    expect(useAppStore.getState().appConfig?.model).toBe('o3-mini');
  });
  it('image notice opens a filtered list; second action switches to a vision model', async () => {
    render(<ModelChip hasImage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Choisir un modèle qui voit' }));
    const menu = screen.getByTestId('model-chip-menu');
    expect(within(menu).getByRole('checkbox')).toHaveProperty('checked', true);
    fireEvent.click(await within(menu).findByRole('button', { name: 'GPT-4o' }));
    await waitFor(() => expect(screen.queryByTestId('model-vision-notice')).toBeNull());
    expect(switchModel).toHaveBeenCalledTimes(1);
    expect(within(menu).queryByRole('button', { name: 'o3-mini' })).toBeNull();
  });
  it('Escape closes the menu and restores focus to the chip', async () => {
    render(<ModelChip />);
    fireEvent.click(screen.getByTestId('model-chip'));
    await screen.findByRole('button', { name: 'GPT-4o' });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('model-chip-menu')).toBeNull();
    expect(document.activeElement).toBe(screen.getByTestId('model-chip'));
  });
  it('three translated modes call the callback and expose their pressed state', () => {
    const onChange = vi.fn();
    render(<ModeSegment value="plan" onChange={onChange} />);
    expect(screen.getByRole('button', { name: 'Planifier' }).getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Discuter' }));
    expect(onChange).toHaveBeenCalledWith('discuss');
    fireEvent.click(screen.getByRole('button', { name: 'Agir' }));
    expect(onChange).toHaveBeenLastCalledWith('act');
  });
  it('read-only modes persist plan permission; Act restores normal confirmations', async () => {
    useAppStore.setState({ activeSessionId: 'a', sessions: [{ id: 'a', permissionMode: 'default' }] as never });
    render(<SessionModeSegment />);
    fireEvent.click(screen.getByRole('button', { name: 'Discuter' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Discuter' }).getAttribute('aria-pressed')).toBe('true'));
    expect(updateSettings).toHaveBeenCalledWith('a', { permissionMode: 'plan', tags: ['composer:discuss'] });
    fireEvent.click(screen.getByRole('button', { name: 'Planifier' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Planifier' }).getAttribute('aria-pressed')).toBe('true'));
    fireEvent.click(screen.getByRole('button', { name: 'Agir' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Agir' }).getAttribute('aria-pressed')).toBe('true'));
    expect(updateSettings).toHaveBeenLastCalledWith('a', { permissionMode: 'default', tags: ['composer:act'] });
  });
});
