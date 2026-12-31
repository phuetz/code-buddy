import { it, expect } from 'vitest';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { loadTelegramWidgetsConfig } from '../../src/config/telegram-widgets.js';

it.skipIf(!existsSync(process.env.WIDGET_TEST_BROWSER || chromium.executablePath()))('renders WidgetRequestAnswer.result and conditional actions in the shipped approval HTML', async () => {
  const browser = await chromium.launch({ executablePath: process.env.WIDGET_TEST_BROWSER || undefined, headless: true });
  try {
    const page = await browser.newPage();
    await page.route('**/*', route => route.abort());
    await page.setContent(`<script>window.TelegramWidget={chatData:JSON.stringify({id:'abc',status:'En attente',canViewDiff:false,canViewDetails:true}),onEvent:function(n,f){this.render=f},ready:function(){},request:function(d){window.requested=d;return Promise.resolve({result:'Requête refusée ou expirée'})}};</script>${loadTelegramWidgetsConfig().approvalHtml}`);
    await page.getByRole('button', { name: 'Approuver', exact: true }).click();
    await expect.poll(() => page.locator('body').innerText()).toContain('Requête refusée ou expirée');
    expect(await page.locator('body').innerText()).not.toContain('[object Object]');
    expect(await page.getByRole('button', { name: 'Voir le diff' }).isVisible()).toBe(false);
    expect(await page.getByRole('button', { name: 'Voir l’opération' }).isVisible()).toBe(true);
    await page.evaluate(() => {
      const w = (window as unknown as { TelegramWidget: { chatData: string; render(): void } }).TelegramWidget;
      w.chatData = JSON.stringify({ id: 'abc', status: 'Expirée', terminal: true, canViewDiff: true }); w.render();
    });
    expect(await page.getByRole('button', { name: 'Approuver', exact: true }).isDisabled()).toBe(true);
    expect(await page.locator('body').innerText()).toContain('Expirée');
  } finally { await browser.close(); }
});
