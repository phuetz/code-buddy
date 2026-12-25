/** @vitest-environment jsdom */
import React from 'react';
import { act, cleanup, render, screen, within, fireEvent, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const ipc = vi.hoisted(() => ({ isElectron: false, continueSession: vi.fn(), steerSession: vi.fn(), stopSession: vi.fn(), startSession: vi.fn() }));
vi.mock('../src/renderer/hooks/useIPC', () => ({ useIPC: () => ipc }));
vi.mock('../src/renderer/components/ChatHeader', () => ({ ChatHeader: () => null }));
vi.mock('../src/renderer/components/ChatList', () => ({ ChatList: () => null }));
vi.mock('../src/renderer/components/message/TurnArtifactsCard', () => ({ TurnArtifactsCard: () => null }));
vi.mock('../src/renderer/components/UniversalPreviewRail', () => ({ UniversalPreviewRail: () => null }));
vi.mock('../src/renderer/components/MicButton', () => ({ MicButton: () => null }));
import i18n from '../src/renderer/i18n/config';
import { useAppStore } from '../src/renderer/store';
import { ChatView } from '../src/renderer/components/ChatView';
import { StudioChatPanel } from '../src/renderer/components/studio-iterate/StudioChatPanel';
import { HomeView } from '../src/renderer/components/HomeView';

const switchModel = vi.fn();
const updateSettings = vi.fn();
beforeEach(async () => {
  await i18n.changeLanguage('fr');
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
  window.electronAPI = {
    model: { switch: switchModel.mockResolvedValue(true), capabilities: vi.fn(async (model: string) => ({ supportsVision: model === 'gpt-4o' })) },
    config: { listModels: vi.fn(async () => [{ id: 'o3-mini', name: 'o3-mini' }, { id: 'gpt-4o', name: 'GPT-4o' }]) },
    session: { updateSettings: updateSettings.mockResolvedValue(true) },
    permission: { setMode: vi.fn().mockResolvedValue(true) },
  } as unknown as Window['electronAPI'];
  useAppStore.setState({ sessions: [], activeSessionId: null, appConfig: { provider: 'openai', model: 'o3-mini' } as never, permissionMode: 'default' });
  useAppStore.getState().addSession({ id: 'e4-session', title: 'E4', mountedPaths: [], allowedTools: [], memoryEnabled: false, model: 'o3-mini', status: 'idle', createdAt: Date.now(), updatedAt: Date.now() });
  useAppStore.getState().setActiveSession('e4-session');
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
describe('E4 — le champ porte le modèle en session', () => {
  it('chat : la puce Modèle reste dans le DOM avec activeSessionId défini', async () => {
    await act(async () => { render(<ChatView />); });
    expect(within(screen.getByTestId('message-composer')).queryByTestId('model-chip'), 'Chat en session : la puce Modèle doit être présente dans le champ').not.toBeNull();
  });
  it('studio : la puce Modèle reste dans le DOM avec activeSessionId défini', () => {
    render(<StudioChatPanel messages={[]} onModeChange={vi.fn()} />);
    expect(within(screen.getByTestId('studio-chat')).queryByTestId('model-chip'), 'Studio en session : la puce Modèle doit être présente dans le champ').not.toBeNull();
  });
  it('accueil : propose aussi le modèle et les trois modes dans le champ', () => {
    useAppStore.getState().setActiveSession(null);
    render(<HomeView />);
    const form = screen.getByTestId('home-composer');
    expect(within(form).getByTestId('model-chip')).toBeTruthy();
    expect(within(form).getByTestId('mode-segment').textContent).toBe('DiscuterPlanifierAgir');
  });
  it('studio : le choix du modèle actualise la session utilisée par le studio', async () => {
    render(<StudioChatPanel messages={[]} onModeChange={vi.fn()} />);
    fireEvent.click(screen.getByTestId('model-chip'));
    fireEvent.click(await screen.findByRole('button', { name: 'GPT-4o' }));
    await waitFor(() => expect(screen.getByTestId('model-chip').textContent).toContain('gpt-4o'));
    expect(switchModel).toHaveBeenCalledWith('gpt-4o');
    expect(updateSettings).toHaveBeenCalledWith('e4-session', { model: 'gpt-4o' });
  });

  it.each(['discuss', 'plan'] as const)('chat : %s envoie son intention avec les permissions de planification', async (mode) => {
    await act(async () => { render(<ChatView />); });
    fireEvent.click(screen.getByTestId(`composer-mode-${mode}`));
    await waitFor(() => expect(screen.getByTestId(`composer-mode-${mode}`).getAttribute('aria-pressed')).toBe('true'));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Une idée' } });
    fireEvent.submit(screen.getByTestId('message-composer').querySelector('form')!);
    await waitFor(() => expect(ipc.continueSession).toHaveBeenCalledTimes(1));
    const blocks = ipc.continueSession.mock.calls[0][1] as Array<{ type: string; text?: string }>;
    expect(blocks[0].text).toBe(`${i18n.t(`composer.${mode}Prompt`)}\n\nUne idée`);
    expect(useAppStore.getState().sessions[0].permissionMode).toBe('plan');
  });
  it('accueil : le premier tour conserve le mode choisi', async () => {
    useAppStore.getState().setActiveSession(null);
    ipc.startSession.mockResolvedValue(null);
    render(<HomeView />);
    fireEvent.click(screen.getByRole('button', { name: 'Discuter' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Discuter' }).getAttribute('aria-pressed')).toBe('true'));
    fireEvent.change(screen.getByTestId('home-input'), { target: { value: 'Une idée' } });
    fireEvent.submit(screen.getByTestId('home-composer'));
    await waitFor(() => expect(ipc.startSession).toHaveBeenCalledTimes(1));
    expect(ipc.startSession.mock.calls[0][1]).toBe(`${i18n.t('composer.discussPrompt')}\n\nUne idée`);
    expect(ipc.startSession.mock.calls[0][5]).toEqual({ permissionMode: 'plan' });
  });

  it('studio : reprend le mode persistant quand on quitte le chat pour le studio', () => {
    useAppStore.getState().updateSession('e4-session', { permissionMode: 'plan', tags: ['composer:plan'] });
    const onModeChange = vi.fn();
    render(<StudioChatPanel messages={[]} mode="build" onModeChange={onModeChange} />);
    expect(screen.getByRole('button', { name: 'Planifier' }).getAttribute('aria-pressed')).toBe('true');
    expect(onModeChange).toHaveBeenCalledWith('discuss');
  });

  it.each(['rejet IPC', 'réponse nulle', 'capacité inconnue'] as const)('studio : %s explique le blocage image et permet le choix d’un modèle compatible', async (failure) => {
    window.electronAPI.model.capabilities = vi.fn(async (model: string) => {
      if (model === 'gpt-4o') return { supportsVision: true };
      if (failure === 'rejet IPC') throw new Error('IPC indisponible');
      return failure === 'réponse nulle' ? null : { supportsVision: null };
    }) as never;
    const onSend = vi.fn();
    await act(async () => {
      render(<StudioChatPanel messages={[]} onSend={onSend} attachments={[{ id: 'image', kind: 'image', label: 'maquette.png', onRemove: vi.fn() }]} />);
    });
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Adapter la maquette' } });
    const send = screen.getByRole('button', { name: 'Envoyer' });
    expect(send).toHaveProperty('disabled', true);
    const notice = screen.queryByTestId('model-vision-notice');
    expect(notice, `${failure} : le studio doit expliquer pourquoi l’image bloque l’envoi`).not.toBeNull();
    expect(notice?.textContent).toContain('La lecture des images par ce modèle n’est pas confirmée.');
    expect(notice?.textContent).not.toContain('Ce modèle ne lit pas les images.');
    fireEvent.click(screen.getByRole('button', { name: 'Choisir un modèle qui voit' }));
    const menu = screen.getByTestId('model-chip-menu');
    expect(within(menu).getByRole('checkbox')).toHaveProperty('checked', true);
    fireEvent.click(await within(menu).findByRole('button', { name: 'GPT-4o' }));
    await waitFor(() => expect(send).toHaveProperty('disabled', false));
    expect(screen.queryByTestId('model-vision-notice')).toBeNull();
    expect(screen.getByTestId('studio-attachment-image').textContent).toContain('maquette.png');
    expect(screen.getByRole('textbox')).toHaveProperty('value', 'Adapter la maquette');
    expect(switchModel).toHaveBeenCalledWith('gpt-4o');
    expect(onSend).not.toHaveBeenCalled();
  });

  it('studio : la vérification vision en attente explique le blocage puis libère le même brouillon', async () => {
    let confirmVision!: (caps: { supportsVision: boolean }) => void;
    window.electronAPI.model.capabilities = vi.fn(() => new Promise((resolve) => { confirmVision = resolve; })) as never;
    render(<StudioChatPanel messages={[]} attachments={[{ id: 'image', kind: 'image', label: 'maquette.png', onRemove: vi.fn() }]} />);
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Adapter la maquette' } });
    const send = screen.getByRole('button', { name: 'Envoyer' });
    expect(send).toHaveProperty('disabled', true);
    expect(screen.queryByTestId('model-vision-notice'), 'Vision en attente : le studio doit expliquer pourquoi l’image bloque l’envoi').not.toBeNull();
    await act(async () => { confirmVision({ supportsVision: true }); });
    expect(send).toHaveProperty('disabled', false);
    expect(screen.queryByTestId('model-vision-notice')).toBeNull();
    expect(screen.getByRole('textbox')).toHaveProperty('value', 'Adapter la maquette');
  });
});
