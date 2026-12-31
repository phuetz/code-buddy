// @vitest-environment jsdom
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import i18n from '../src/renderer/i18n/config';
import { LivingBriefing } from '../src/renderer/components/LivingBriefing';
import { buildLivingBriefing } from '../src/renderer/components/living-briefing-model';
import type { MaisonSnapshotPayload } from '../src/shared/maison-ipc';

vi.mock('../src/renderer/components/VoiceOutputToggle', () => ({ speakText: vi.fn() }));
afterEach(cleanup);

const maison: MaisonSnapshotPayload = {
  status: 'ready', snapshot: { day: { kind: 'workday' }, mode: 'normal' },
  activeTimers: [], foodProfile: { configured: false, constraintCount: 0, unknownCount: 0 }, warnings: [],
};

it.each([['en', 'Home today', 'Refresh briefing'], ['zh', '今日家庭', '刷新简报']])(
  'renders a localized briefing in %s', async (lang, heading, refresh) => {
    await i18n.changeLanguage(lang);
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maison: { snapshot: async () => maison } } });
    const { container } = render(<LivingBriefing sessions={[]} onOpenMissionControl={() => {}} />);
    await waitFor(() => expect(screen.getByTestId('living-briefing-maison').textContent).toContain(heading));
    expect(screen.getByLabelText(refresh)).toBeTruthy();
    expect(container.innerHTML).not.toMatch(/Actualiser|Maison aujourd|relève probante|Aucun repas|Journée de travail|Je rassemble|Écouter/);
    expect(screen.getByText(heading).className).not.toContain('opacity-80');
  },
);

describe('all generated household cues use the selected language', () => {
  it.each(['normal', 'guests', 'silent', 'rest', 'focus', 'away', 'free-day', 'cooking'] as const)('%s', async (mode) => {
    await i18n.changeLanguage('en');
    const input = { now: Date.now(), activities: [], sessions: [], snapshot: null, daemonRunning: false, artifact: null, maison: { ...maison, snapshot: { ...maison.snapshot, mode } } };
    const model = buildLivingBriefing(input, (key, fallback, params) => String(i18n.t(key, { defaultValue: fallback, ...params })));
    expect(JSON.stringify(model)).not.toMatch(/Maison|Journée|silencieuse|protégé|présence|repas|contexte|rassemble|prêt|avance|n’exige|invités|urgent n’est/);
    expect(model.greeting).toMatch(/Good/);
  });
});

it.each([['fr', /1 session mise à jour/], ['en', /\b1 updated session\b/]] as const)(
  'keeps counted sentences grammatical in %s', async (lang, expected) => {
    await i18n.changeLanguage(lang);
    const now = Date.now();
    const model = buildLivingBriefing({
      now, activities: [], snapshot: null, daemonRunning: false, artifact: null,
      sessions: [{ id: 'one', title: 'One', status: 'idle', createdAt: now, updatedAt: now, mountedPaths: [], allowedTools: [], memoryEnabled: false }],
    }, (key, fallback, params) => String(i18n.t(key, { defaultValue: fallback, ...params })));
    expect(model.summary).toMatch(expected);
  },
);
