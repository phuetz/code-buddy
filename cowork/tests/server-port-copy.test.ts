import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

it('describes the shared WebSocket port in server settings', () => {
  expect(readFileSync('src/renderer/components/settings/SettingsServer.tsx', 'utf8'))
    .toContain('WebSocket uses /ws on the same port.');
});

it.each(['en', 'fr', 'zh'])('uses /ws in the %s server tooltip', locale => {
  const strings = JSON.parse(readFileSync('src/renderer/i18n/locales/' + locale + '.json', 'utf8'));
  expect(strings.titlebar.server.tooltipStopped).toContain('/ws');
  expect(strings.titlebar.server.tooltipStopped).not.toContain('3001');
});
