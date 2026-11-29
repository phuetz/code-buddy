/**
 * @vitest-environment jsdom
 *
 * Cowork E7 (reprise 2) — l'échec de sélection d'un élément de l'aperçu.
 *
 * La contre-revue a assemblé le vrai `PreviewBridge.inspect()` (processus principal) avec le vrai hook
 * `useStudioRequestContext` et `StudioChatPanel` : quand la frame de l'aperçu est absente, le pont répond
 * `frame de l'aperçu introuvable` (français, fixe) et le hook l'insérait dans une phrase traduite, puis
 * gardait cette phrase dans un état React. Deux défauts : une phrase française dans un écran anglais, et
 * un message déjà affiché qui ne suit pas un changement de langue.
 *
 * Ici : le pont répond avec un CODE stable (`frame-missing`, `not-loopback`, `script-failed`) ; l'écran
 * retient un cas et traduit au rendu ; le message du pont, libre, va dans « Détails techniques ».
 */
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import i18n from '../src/renderer/i18n/config';
import { PreviewBridge } from '../src/main/studio/preview-bridge';
import { PreviewPane } from '../src/renderer/components/studio/PreviewPane';
import { useStudioRequestContext } from '../src/renderer/components/studio/use-studio-request-context';
import { StudioChatPanel } from '../src/renderer/components/studio-iterate/StudioChatPanel';
import { expectEnglish as expectEnglishWith, expectFrench as expectFrenchWith, readable } from './helpers/one-language';

const PREVIEW_URL = 'http://127.0.0.1:5173/';
const NOTICE_TECHNICAL = 'studio-chat-notice-technical';
const FRENCH_IN_EN = ['Sélection impossible', 'frame de l’aperçu', 'introuvable', 'aperçu non loopback'];
const ENGLISH_IN_FR = ['Selection failed', 'preview', 'frame'];

/** Pont réel, `webContents` réel dans sa forme : une frame ou aucune. */
function bridgeWith(frames: Array<{ url: string; executeJavaScript: () => Promise<unknown> }>) {
  const bridge = new PreviewBridge();
  const sender = { id: 7, mainFrame: { framesInSubtree: frames } } as never;
  return (request: { url: string; enable: boolean }) => bridge.inspect(sender, request);
}

function Harness() {
  const ctx = useStudioRequestContext({ root: '/proj', previewUrl: PREVIEW_URL, previewRunning: true, devPid: null, model: 'gpt-4.1', lockedFiles: () => [] });
  return (
    <div>
      <PreviewPane url={PREVIEW_URL} status="running" onReload={() => {}} onToggleSelect={ctx.toggleSelect} selecting={ctx.selecting} />
      <StudioChatPanel
        messages={[]}
        suggestions={[]}
        mode="build"
        onModeChange={() => {}}
        onSend={() => {}}
        contextPanel={<div />}
        notice={ctx.notice}
        noticeDetails={ctx.noticeDetails}
      />
    </div>
  );
}

const useBridge = (inspect: ReturnType<typeof bridgeWith>) => {
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    model: { capabilities: vi.fn(async () => ({ supportsVision: false })), switch: vi.fn() },
    config: { listModels: vi.fn(async () => []) },
    studio: { preview: { watch: vi.fn(async () => ({ ok: true })), onConsole: vi.fn(() => () => {}), inspect: vi.fn(inspect), locate: vi.fn() } },
  };
};

const switchTo = async (lang: string) => {
  await act(async () => {
    await i18n.changeLanguage(lang);
  });
};

const clickSelect = async () => {
  await act(async () => {
    fireEvent.click(screen.getByTestId('preview-select'));
  });
};

beforeEach(() => {
  Element.prototype.scrollIntoView = () => {};
});
afterEach(cleanup);
afterAll(async () => {
  await i18n.changeLanguage('en');
});

describe.each([
  ['fr', (s: string[]) => expectFrenchWith(s, ENGLISH_IN_FR)],
  ['en', (s: string[]) => expectEnglishWith(s, FRENCH_IN_EN)],
] as Array<[string, (s: string[]) => void]>)('E7 reprise 2 — échec de sélection de l’aperçu en %s', (lang, expectOneLanguage) => {
  beforeEach(async () => {
    await switchTo(lang);
  });

  it('frame de l’aperçu absente (vrai PreviewBridge.inspect) : une phrase dans la langue active, rien de l’autre langue', async () => {
    useBridge(bridgeWith([]));
    const view = render(<Harness />);
    await clickSelect();
    const notice = await screen.findByTestId('studio-chat-notice');
    expect(notice.textContent).toBeTruthy();
    expectOneLanguage(readable(view.container, [NOTICE_TECHNICAL]));
    expect(readable(notice, [NOTICE_TECHNICAL]).join(' ')).not.toContain('introuvable');
  });

  it('le message du pont reste lisible, intact, dans « Détails techniques » replié', async () => {
    useBridge(bridgeWith([]));
    render(<Harness />);
    await clickSelect();
    const details = (await screen.findByTestId(NOTICE_TECHNICAL)) as HTMLDetailsElement;
    expect(details.tagName).toBe('DETAILS');
    expect(details.open).toBe(false);
    expect(details.textContent).toContain("frame de l'aperçu introuvable");
  });

  it('un script refusé par la frame : phrase générique traduite, message libre dans les détails', async () => {
    useBridge(bridgeWith([{ url: PREVIEW_URL, executeJavaScript: () => Promise.reject(new Error('Script failed to execute, see console')) }]));
    const view = render(<Harness />);
    await clickSelect();
    await screen.findByTestId('studio-chat-notice');
    expectOneLanguage(readable(view.container, [NOTICE_TECHNICAL]));
    expect((await screen.findByTestId(NOTICE_TECHNICAL)).textContent).toContain('Script failed to execute, see console');
  });
});

describe('E7 reprise 2 — un message déjà affiché suit un changement de langue', () => {
  it.each([
    ['fr', 'en'],
    ['en', 'fr'],
  ] as const)('l’échec chargé en %s passe en %s sans nouveau clic ni nouvel appel du pont', async (from, to) => {
    await switchTo(from);
    useBridge(bridgeWith([]));
    const view = render(<Harness />);
    await clickSelect();
    const before = (await screen.findByTestId('studio-chat-notice')).textContent;
    const inspect = (window as unknown as { electronAPI: { studio: { preview: { inspect: ReturnType<typeof vi.fn> } } } }).electronAPI.studio.preview.inspect;
    await switchTo(to);
    const after = screen.getByTestId('studio-chat-notice').textContent;
    expect(after).not.toBe(before);
    expect(inspect).toHaveBeenCalledTimes(1);
    (to === 'fr' ? expectFrenchWith : expectEnglishWith)(readable(view.container, [NOTICE_TECHNICAL]), to === 'fr' ? ENGLISH_IN_FR : FRENCH_IN_EN);
  });

  it('les refus d’image suivent aussi la langue (même état « notice » du hook)', async () => {
    await switchTo('fr');
    useBridge(bridgeWith([]));
    let attach: (file: File) => void = () => {};
    function ImageHarness() {
      const ctx = useStudioRequestContext({ root: '/proj', previewUrl: null, previewRunning: false, devPid: null, model: 'gpt-4.1', lockedFiles: () => [] });
      attach = ctx.attachImage;
      return <div data-testid="notice">{ctx.notice}</div>;
    }
    render(<ImageHarness />);
    await act(async () => {
      attach(new File(['x'], 'doc.pdf', { type: 'application/pdf' }));
    });
    const fr = screen.getByTestId('notice').textContent;
    expect(fr).toBeTruthy();
    await switchTo('en');
    expect(screen.getByTestId('notice').textContent).not.toBe(fr);
  });
});

describe('E7 reprise 2 — le pont écrit des codes stables', () => {
  it('chaque refus du pont porte un code, en plus du message technique', async () => {
    expect(await bridgeWith([])({ url: PREVIEW_URL, enable: true })).toMatchObject({ ok: false, code: 'frame-missing', error: "frame de l'aperçu introuvable" });
    expect(await bridgeWith([])({ url: 'https://example.com/', enable: true })).toMatchObject({ ok: false, code: 'not-loopback' });
    expect(
      await bridgeWith([{ url: PREVIEW_URL, executeJavaScript: () => Promise.reject(new Error('boom')) }])({ url: PREVIEW_URL, enable: true }),
    ).toMatchObject({ ok: false, code: 'script-failed', error: 'boom' });
    expect(await bridgeWith([{ url: PREVIEW_URL, executeJavaScript: async () => true }])({ url: PREVIEW_URL, enable: true })).toEqual({ ok: true });
  });
});
