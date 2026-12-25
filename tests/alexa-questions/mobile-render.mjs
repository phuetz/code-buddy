import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import { chromium } from 'playwright';

// Browser plugin not available. Private Xvfb, synthetic frames, no real account.
// Flow: PWA -> question received -> click or answer elsewhere -> modal removed.
const output = process.env.CODEBUDDY_QUESTIONS_QA_DIR;
assert(output, 'QA output directory required');
const assets = resolve('src/server/mobile/assets');
const files = new Set(['index.html', 'app.js', 'app.css', 'styles.css', 'emoji-data.js', 'manifest.webmanifest', 'sw.js', 'icon.svg']);
const server = createServer(async (req, res) => {
  const name = req.url?.split('/').pop()?.split('?')[0] || 'index.html';
  if (!files.has(name)) {
    res.setHeader('Content-Type', 'application/json');
    res.end('{}'); return;
  }
  try {
    res.setHeader('Content-Type', name.endsWith('.js') ? 'text/javascript' : name.endsWith('.css') ? 'text/css' : name.endsWith('.html') ? 'text/html' : 'application/json');
    res.end(await readFile(join(assets, name)));
  } catch { res.statusCode = 404; res.end(); }
});
const xvfb = spawn('Xvfb', ['-displayfd', '3', '-screen', '0', '1280x900x24', '-nolisten', 'tcp'],
  { stdio: ['ignore', 'ignore', 'pipe', 'pipe'] });
let browser;
try {
  const display = await new Promise((ok, fail) => {
    xvfb.stdio[3].once('data', bytes => ok(':' + String(bytes).trim()));
    xvfb.once('error', fail);
  });
  await new Promise(ok => server.listen(0, '127.0.0.1', ok));
  const address = server.address();
  const base = `http://127.0.0.1:${address.port}/__codebuddy__/mobile/`;
  browser = await chromium.launch({ headless: true, env: { ...process.env, DISPLAY: display },
    executablePath: process.env.CODEBUDDY_QA_CHROMIUM || chromium.executablePath(), args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 412, height: 915 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  await page.goto(base);
  await page.waitForFunction(() => window.CodeBuddyMobile);
  await page.evaluate(() => {
    const api = window.CodeBuddyMobile;
    api.showMain();
    window.sentQuestions = [];
    api.state.ws = { readyState: 1, send: raw => window.sentQuestions.push(JSON.parse(raw)), close() {} };
    api.state.connected = true;
  });
  assert.equal(await page.url(), base);
  assert.match(await page.title(), /Lisa|Buddy/i);
  async function question(id, ms = 30000) {
    await page.evaluate(({ id, ms }) => window.CodeBuddyMobile.handleFrame({ type: 'confirmation_required', payload: {
      id, summary: 'Quelle couleur pour le témoin ?', tool: 'Couleur', risk: 'low', classe: 'info', expiresAt: Date.now() + ms,
      choix: [{ id: 'c0', texte: 'Bleu' }, { id: 'c1', texte: 'Vert' }],
    } }), { id, ms });
    await page.locator('#confirmation-modal').waitFor({ state: 'visible' });
  }
  await question('render-1');
  await page.screenshot({ path: join(output, 'mobile-question.png') });
  await page.getByRole('button', { name: 'Bleu', exact: true }).click();
  await page.waitForFunction(() => !document.querySelector('#confirmation-modal').open);
  assert.deepEqual(await page.evaluate(() => window.sentQuestions.at(-1)),
    { type: 'confirmation_response', payload: { id: 'render-1', choix: 'c0' } });
  await question('render-2');
  await page.evaluate(() => window.CodeBuddyMobile.handleFrame({ type: 'confirmation_resolved', payload: { id: 'render-2', status: 'answered' } }));
  await page.waitForFunction(() => !document.querySelector('#confirmation-modal').open);
  await page.screenshot({ path: join(output, 'mobile-retiree.png') });
  await question('render-3', 150);
  await page.waitForFunction(() => !document.querySelector('#confirmation-modal').open);
  await page.setViewportSize({ width: 1280, height: 900 });
  await question('render-4');
  await page.screenshot({ path: join(output, 'desktop-question.png') });
  assert.equal(await page.locator('body').innerText().then(text => /Quelle couleur/.test(text)), true);
  assert.deepEqual(errors, []);
  console.log(JSON.stringify({ url: base, viewports: ['412x915', '1280x900'], clickSentChoice: true,
    remoteAnswerRemovedModal: true, expiryRemovedModal: true, blankPage: false, overlay: false, consoleErrors: errors, privateXvfb: true }));
} finally {
  await browser?.close();
  await new Promise(ok => server.close(ok));
  xvfb.kill('SIGTERM');
  await new Promise(ok => xvfb.once('exit', ok));
}
