import { readFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { runInNewContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

const main = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8');

it('forces safe guest preferences even if the renderer requests the opposite', () => {
  const on = vi.fn();
  const handler = main.match(/contents\.on\('will-attach-webview'[\s\S]*?\n  }\);/)?.[0];
  expect(handler).toBeDefined();
  runInNewContext(stripTypeScriptTypes(handler!), { contents: { on } });
  const preferences = {
    sandbox: false, webSecurity: false, nodeIntegration: true, contextIsolation: false,
    nodeIntegrationInWorker: true, nodeIntegrationInSubFrames: true, preload: 'untrusted',
  };
  on.mock.calls[0]![1]({}, preferences, { src: 'https://example.test/' });
  expect(preferences).toEqual({
    sandbox: true, webSecurity: true, nodeIntegration: false, contextIsolation: true,
    nodeIntegrationInWorker: false, nodeIntegrationInSubFrames: false,
  });
});
