// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import i18n from '../src/renderer/i18n/config';
import { VoiceChatOverlay } from '../src/renderer/components/VoiceChatOverlay';

vi.mock('../src/renderer/hooks/useIPC', () => ({ useIPC: () => ({}) }));
afterEach(cleanup);

it.each([
  ['en', 'Voice settings', 'Dictate', 'Response', 'extended research', 'Voice speed'],
  ['fr', 'Paramètres voix', 'Dicter', 'Réponse', 'recherche longue', 'Vitesse de la voix'],
])('uses the %s voice controls and mission reasons', async (lang, settings, mic, response, reason, speed) => {
  await i18n.changeLanguage(lang);
  render(<VoiceChatOverlay isOpen onClose={vi.fn()} />);
  expect(screen.getByLabelText(mic)).toBeTruthy();
  expect(screen.getByTestId('voice-realtime-hud').textContent).toContain(response);
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Deep research' } });
  expect(screen.getByTestId('voice-mission-recommendation').textContent).toContain(reason);
  fireEvent.click(screen.getByTitle(settings));
  expect(screen.getByText(speed)).toBeTruthy();
});

it.each(['fr', 'en', 'zh'])('defines bookmark, steer and voice errors in %s without fallback', lang => {
  for (const key of ['bookmarks.writeFailed', 'bookmarks.userMessage', 'bookmarks.assistantMessage',
    'messageCard.steerDelivered', 'messageCard.steerQueued', 'voiceOverlay.transcriptionError',
    'voiceOverlay.createError', 'voiceOverlay.cancelError', 'voiceOverlay.sendError']) {
    expect.soft(i18n.getResource(lang, 'translation', key), key).toBeTruthy();
  }
});
