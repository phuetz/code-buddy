/**
 * @vitest-environment jsdom
 *
 * F15 côté interface : sans dossier de travail, la destination par défaut est un nom
 * relatif qui finirait dans le dossier d'installation. Le compositeur bloque alors la
 * génération et l'explique ; avec un dossier de travail, il envoie au gabarit un chemin
 * complet sous ce dossier (le processus principal refuse tout chemin relatif).
 */
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import i18n from '../src/renderer/i18n/config';
import { StudioComposer, type TemplateCard } from '../src/renderer/components/studio/StudioComposer';

const TEMPLATES: TemplateCard[] = [
  { id: 'react-ts', label: 'React + TypeScript (bare)', description: 'Minimal Vite web app.' },
];

beforeEach(async () => {
  (window as unknown as { electronAPI: unknown }).electronAPI = {};
  await act(async () => { await i18n.changeLanguage('en'); });
});
afterEach(cleanup);

function mount(workingDir: string) {
  const onScaffold = vi.fn();
  const onGenerateWithAI = vi.fn();
  const view = render(
    <StudioComposer templates={TEMPLATES} onScaffold={onScaffold} onGenerateWithAI={onGenerateWithAI} onPrompt={() => undefined} workingDir={workingDir} />,
  );
  fireEvent.change(view.container.querySelector('textarea') as HTMLTextAreaElement, { target: { value: 'Une page de recette' } });
  return { onScaffold, onGenerateWithAI };
}

const templateButton = () => screen.getByTitle('Generate from a template (fast, no AI)') as HTMLButtonElement;
const aiButton = () => screen.getByText('Generate with AI').closest('button') as HTMLButtonElement;

describe('StudioComposer — destination (F15)', () => {
  it('blocks generation and explains why when no workspace is chosen', () => {
    const { onScaffold, onGenerateWithAI } = mount('');
    fireEvent.change(screen.getByLabelText('Destination folder'), { target: { value: 'page-de-recette' } });
    expect(screen.getByTestId('studio-destination-hint').textContent).toMatch(/workspace folder/);
    expect(templateButton().disabled).toBe(true);
    expect(aiButton().disabled).toBe(true);
    fireEvent.click(templateButton());
    fireEvent.click(aiButton());
    expect(onScaffold).not.toHaveBeenCalled();
    expect(onGenerateWithAI).not.toHaveBeenCalled();
  });

  it('sends the template a full path under the workspace for a relative name', () => {
    const { onScaffold } = mount('/espace/projets');
    fireEvent.change(screen.getByLabelText('Destination folder'), { target: { value: 'page-de-recette' } });
    expect(screen.queryByTestId('studio-destination-hint')).toBeNull();
    fireEvent.click(templateButton());
    expect(onScaffold).toHaveBeenCalledWith(expect.objectContaining({ targetDir: '/espace/projets/page-de-recette' }));
  });

  it('keeps an absolute destination as typed', () => {
    const { onScaffold } = mount('');
    fireEvent.change(screen.getByLabelText('Destination folder'), { target: { value: '/ailleurs/app' } });
    fireEvent.click(templateButton());
    expect(onScaffold).toHaveBeenCalledWith(expect.objectContaining({ targetDir: '/ailleurs/app' }));
  });
});
