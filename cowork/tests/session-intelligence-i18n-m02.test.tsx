// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import i18n from '../src/renderer/i18n/config';
import { SessionIntelligenceBar } from '../src/renderer/components/SessionIntelligenceBar';
import { useAppStore } from '../src/renderer/store';
import type { AppConfig, Session } from '../src/renderer/types';

vi.mock('../src/renderer/components/ModelSwitcher', () => ({
  ModelSwitcher: () => <button data-testid="legacy-model-switcher">Model</button>,
}));

const session: Session = {
  id: 'm02', title: 'M02', status: 'idle', createdAt: 0, updatedAt: 0,
  mountedPaths: [], allowedTools: [], memoryEnabled: false,
};

beforeEach(() => {
  useAppStore.setState({
    sessions: [session], activeSessionId: session.id, newShellEnabled: true,
    appConfig: {
      activeConfigSetId: 'local', model: 'qwen3:1b', configSets: [{
        id: 'local', name: 'Default', isSystem: true, provider: 'ollama', activeProfileKey: 'ollama',
        profiles: { ollama: { apiKey: '', model: 'qwen3:1b' } },
        enableThinking: false, updatedAt: '',
      }],
    } as AppConfig,
  });
});
afterEach(cleanup);

describe('M02 session intelligence', () => {
  it.each([
    ['en', 'Session reasoning effort', 'Off', 'Fast', 'Local'],
    ['fr', 'Effort de raisonnement de la session', 'Désactivé', 'Rapide', 'Local'],
    ['zh', '会话推理强度', '关闭', '快速', '本地'],
  ])('translates labels and options in %s while preserving stored values', async (lang, label, off, fast, local) => {
    await i18n.changeLanguage(lang);
    const { container } = render(<SessionIntelligenceBar />);
    const thinking = screen.getByLabelText(label);
    expect(thinking.textContent).toContain(off);
    expect(screen.getByTestId('session-fast-mode').textContent).toContain(fast);
    expect(container.textContent).toContain(local);
    expect(container.textContent).not.toMatch(/\b(off|minimal|low|FAST)\b/);
    if (lang !== 'en') expect(container.textContent).not.toContain('Default');
    if (lang === 'en') expect(container.innerHTML).not.toMatch(/Runtime isolé|Effort de raisonnement|Gouverneur temps réel/);
    fireEvent.change(thinking, { target: { value: 'high' } });
    expect(useAppStore.getState().sessions[0]?.intelligence?.thinkingLevel).toBe('high');
  });

  it('shows a single model control with the new shell and keeps the legacy control otherwise', async () => {
    await i18n.changeLanguage('en');
    const { rerender } = render(<SessionIntelligenceBar />);
    expect(screen.queryByTestId('legacy-model-switcher')).toBeNull();
    useAppStore.setState({ newShellEnabled: false });
    rerender(<SessionIntelligenceBar />);
    expect(screen.getByTestId('legacy-model-switcher')).toBeTruthy();
  });
});
