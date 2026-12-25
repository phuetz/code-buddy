/**
 * Audit du 21/10/2026, n° 7 — défaut relevé par la revue du 22/10/2026
 * (`Partage/20261021-cb-securite-bloquants/revue/RAPPORT.md`, C).
 *
 * Depuis le correctif du n° 7, `allowedUsers` porte sur l'identité de la trame
 * `auth`. Mais la page servie par le canal n'envoyait que `{ type: 'auth',
 * token }` : l'identité restait l'UUID aléatoire de la connexion, et dès
 * qu'une liste blanche était posée, plus aucun message de la vraie interface
 * ne passait, sans aucun message d'erreur.
 *
 * Banc : la VRAIE page du canal dans un Chromium headless (Playwright, aucun
 * écran), le vrai canal sur le bouclage. Ignoré si Chromium n'est pas installé
 * (PLAYWRIGHT_BROWSERS_PATH).
 */
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { WebChatChannel, type WebChatConfig } from '../../../src/channels/webchat/index.js';
import { resetDMPairing } from '../../../src/channels/dm-pairing.js';

async function loadChromium(): Promise<import('playwright').Browser | null> {
  try {
    const { chromium } = await import('playwright');
    return await chromium.launch({ headless: true });
  } catch {
    return null;
  }
}

const browser = await loadChromium();
const channels: WebChatChannel[] = [];

afterEach(async () => {
  for (const channel of channels.splice(0)) await channel.disconnect();
});

describe.skipIf(!browser)('audit n° 7 — interface WebChat et liste blanche', { timeout: 60_000 }, () => {
  async function open(config: Partial<WebChatConfig>) {
    resetDMPairing();
    const channel = new WebChatChannel({ type: 'webchat', enabled: true, port: 0, ...config } as WebChatConfig);
    channels.push(channel);
    await channel.connect();
    const { port } = channel.getStatus().info as { port: number };
    const delivered: Array<{ from: string; content: string }> = [];
    channel.on('message', (m: { sender: { id: string }; content: string }) => delivered.push({ from: m.sender.id, content: m.content }));
    const page = await browser!.newPage();
    await page.goto(`http://127.0.0.1:${port}/`);
    return { channel, page, delivered };
  }

  async function say(page: import('playwright').Page, text: string) {
    await page.locator('#msg-input').waitFor({ state: 'visible' });
    await page.waitForFunction(() => !(document.getElementById('msg-input') as HTMLInputElement).disabled, null, { timeout: 10_000 });
    await page.fill('#msg-input', text);
    await page.click('#send-btn');
  }

  it("un utilisateur de la liste blanche écrit depuis la vraie page", async () => {
    const { page, delivered } = await open({ authToken: 'jeton-factice-n07b', allowedUsers: ['alice'] });
    await page.fill('#user-input', 'alice');
    await page.fill('#token-input', 'jeton-factice-n07b');
    await page.click('#auth-btn');
    await say(page, 'bonjour depuis le navigateur');
    await expect.poll(() => delivered, { timeout: 5_000 }).toEqual([{ from: 'alice', content: 'bonjour depuis le navigateur' }]);
    await page.close();
  });

  it("un utilisateur hors liste est refusé, et la page le dit", async () => {
    const { page, delivered } = await open({ authToken: 'jeton-factice-n07b', allowedUsers: ['alice'] });
    await page.fill('#user-input', 'bob');
    await page.fill('#token-input', 'jeton-factice-n07b');
    await page.click('#auth-btn');
    await expect.poll(() => page.locator('#messages').innerText(), { timeout: 5_000 }).toMatch(/not allowed/i);
    expect(await page.locator('#msg-input').isDisabled()).toBe(true);
    expect(delivered).toEqual([]);
    await page.close();
  });

  it('lien #token= avec liste blanche : la page attend le nom avant de s’authentifier', async () => {
    const { page, delivered } = await open({ authToken: 'jeton-factice-n07b', allowedUsers: ['alice'] });
    const url = page.url();
    await page.goto('about:blank');
    await page.goto(`${url}#token=jeton-factice-n07b`);
    await page.locator('#user-input').waitFor({ state: 'visible', timeout: 5_000 });
    expect(await page.locator('#token-input').inputValue()).toBe('jeton-factice-n07b');
    await page.fill('#user-input', 'alice');
    await page.click('#auth-btn');
    await say(page, 'depuis le lien');
    await expect.poll(() => delivered, { timeout: 5_000 }).toEqual([{ from: 'alice', content: 'depuis le lien' }]);
    await page.close();
  });

  it('sans liste blanche, la page reste sans champ d’identité et fonctionne', async () => {
    const { page, delivered } = await open({ authToken: 'jeton-factice-n07b' });
    expect(await page.locator('#user-input').isVisible()).toBe(false);
    await page.fill('#token-input', 'jeton-factice-n07b');
    await page.click('#auth-btn');
    await say(page, 'sans liste');
    await expect.poll(() => delivered.map((d) => d.content), { timeout: 5_000 }).toEqual(['sans liste']);
    await page.close();
  });
});

afterAll(async () => {
  await browser?.close();
});
