/**
 * C-16 : le chat du tableau de bord servi par `buddy server`
 * (`/__codebuddy__/dashboard/`) doit obtenir une réponse de `/api/chat`.
 * Vrai serveur HTTP, vrai Chromium sans écran, vrais clics ; seul l'agent est simulé.
 */
import type { AddressInfo } from 'net';
import { chromium, type Browser } from 'playwright';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { resetDatabaseManager } from '../../src/database/database-manager.js';
import { chromiumExecutableExists } from '../helpers/cifix2-dependencies.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

vi.mock('../../src/server/agent-adapter.js', async () => {
  const actual = await vi.importActual<typeof import('../../src/server/agent-adapter.js')>(
    '../../src/server/agent-adapter.js',
  );
  function createConversationState() {
    return {
      messages: [],
      chatHistory: [],
      sessionCost: 0,
      routingSessionCost: 0,
      workingDirectory: process.cwd(),
      contextManagerState: {
        summaries: [], systemMessage: null, triggeredWarnings: [], lastTokenCount: 0,
        lastEnhancedResult: null, sessionId: 'dashboard-neutral', peakMessageCount: 0,
        compressionCount: 0, totalTokensSaved: 0, lastCompressionTime: null,
        snapshotCount: 0, enhancedCompression: null,
      },
    };
  }
  return {
    ...actual,
    createServerAgent: vi.fn(async () => {
      let state = createConversationState();
      return {
        processUserMessage: vi.fn(async (input: string) => [
          { type: 'assistant', content: `DASHBOARD_REPLY:${input}` },
        ]),
        processUserMessageStream: vi.fn(async function* () {}),
        getChatHistory: () => [],
        getCurrentModel: () => 'dashboard-test-model',
        setModel: vi.fn(),
        setRecoverySessionId: vi.fn(),
        abortCurrentOperation: vi.fn(),
        addToHistory: (message: { role: string; content: string }) => {
          state.messages.push(message as never);
        },
        exportConversationState: () => structuredClone(state),
        importConversationState: (next: ReturnType<typeof createConversationState>) => {
          state = structuredClone(next);
        },
        executeToolByName: vi.fn(),
        systemPromptReady: Promise.resolve(),
      };
    }),
  };
});

type StartedServer = Awaited<ReturnType<typeof import('../../src/server/index.js').startServer>>;

describe.skipIf(!chromiumExecutableExists())('tableau de bord — chat dans le navigateur', () => {
  let tmpHome = '';
  let previousHome: string | undefined;
  let started: StartedServer | null = null;
  let browser: Browser | null = null;

  beforeEach(() => {
    previousHome = process.env.CODEBUDDY_HOME;
    tmpHome = makeTmpDir('cb-dashboard-chat-');
    process.env.CODEBUDDY_HOME = tmpHome;
    resetDatabaseManager();
  });

  afterEach(async () => {
    await browser?.close();
    browser = null;
    if (started) {
      await new Promise<void>((resolve, reject) => {
        started?.server.close((error) => (error ? reject(error) : resolve()));
      });
      started = null;
    }
    resetDatabaseManager();
    if (previousHome === undefined) delete process.env.CODEBUDDY_HOME;
    else process.env.CODEBUDDY_HOME = previousHome;
    removeTestDir(tmpHome);
  });

  it('envoie le message au format de /api/chat et affiche la réponse, dans une même session', async () => {
    const { startServer } = await import('../../src/server/index.js');
    started = await startServer({
      port: 0,
      host: '127.0.0.1',
      authEnabled: false,
      websocketEnabled: false,
      logging: false,
      rateLimit: false,
      cors: false,
      docsEnabled: false,
    });
    const base = `http://127.0.0.1:${(started.server.address() as AddressInfo).port}`;

    browser = await chromium.launch({ headless: true });
    const page = await browser.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    const bodies: Array<{ messages?: Array<{ role: string; content: string }>; sessionId?: string }> = [];
    page.on('request', (request) => {
      if (request.url().endsWith('/api/chat') && request.method() === 'POST') {
        bodies.push(JSON.parse(request.postData() ?? '{}'));
      }
    });

    const failedResponses: string[] = [];
    page.on('response', (response) => {
      if (response.status() >= 400) failedResponses.push(`${response.status()} ${response.url()}`);
    });
    await page.goto(`${base}/__codebuddy__/dashboard/`, { waitUntil: 'load' });
    // React et ReactDOM sont servis par le routeur lui-même : un 500 ici = page blanche.
    expect({ failedResponses, pageErrors }).toEqual({ failedResponses: [], pageErrors: [] });
    await page.locator('.sidebar-nav .nav-item', { hasText: 'Chat' }).click();

    const input = page.locator('textarea.chat-input');
    await input.fill('bonjour');
    await input.press('Enter');
    await expect.poll(() => page.locator('.chat-msg.assistant').count(), { timeout: 15_000 }).toBe(1);
    await expect.poll(() => input.isDisabled()).toBe(false);
    await input.fill('encore');
    await page.locator('button.chat-send').click();
    await expect.poll(() => page.locator('.chat-msg.assistant').count(), { timeout: 15_000 }).toBe(2);

    expect(await page.locator('.chat-msg.error').allTextContents()).toEqual([]);
    expect(await page.locator('.chat-msg.assistant').allTextContents()).toEqual([
      'DASHBOARD_REPLY:bonjour',
      'DASHBOARD_REPLY:encore',
    ]);
    expect(bodies.map((body) => body.messages)).toEqual([
      [{ role: 'user', content: 'bonjour' }],
      [{ role: 'user', content: 'encore' }],
    ]);
    expect(bodies[0]?.sessionId).toMatch(/^dashboard-/);
    expect(bodies[1]?.sessionId).toBe(bodies[0]?.sessionId);
    expect(pageErrors).toEqual([]);
  }, 60_000);
});
