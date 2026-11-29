// Exercise the existing, unmodified mobile viewer against a candidate GLB.
// No application install, account, provider or external network is needed.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, writeFile, mkdir, rm, mkdtemp } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';

const glb = process.env.LISA_D2_GLB;
const mobileRoot = process.env.LISA_D2_MOBILE_ROOT;
const out = process.env.LISA_D2_OUT;
assert(glb && mobileRoot && out, 'Set LISA_D2_GLB, LISA_D2_MOBILE_ROOT, LISA_D2_OUT');
assert(process.env.HOME.includes('/_qa/'), 'Isolated HOME required');
await mkdir(out, { recursive: true });
const temporary = await mkdtemp('/dev/shm/lisa-d2-');
// Playwright's parent process also creates profiles, before Chrome starts.
const previousTmpdir = process.env.TMPDIR;
process.env.TMPDIR = temporary;
const auth = join(temporary, 'xauthority');
let displayNumber = 185;
while (existsSync(`/tmp/.X11-unix/X${displayNumber}`) || existsSync(`/tmp/.X${displayNumber}-lock`)) displayNumber++;
const display = `:${displayNumber}`;
await writeFile(auth, '', { mode: 0o600 });
execFileSync('xauth', ['-f', auth, 'add', display, '.', randomBytes(16).toString('hex')]);
let browser;
let xvfb;
let server;
const evidence = { viewport: { width: 412, height: 915 }, errors: [], requests: [], display, sandbox: true };
try {
  xvfb = spawn('Xvfb', [display, '-screen', '0', '800x1000x24', '-nolisten', 'tcp', '-noreset', '-auth', auth], { stdio: 'ignore' });
  for (let i = 0; i < 40 && !existsSync(`/tmp/.X11-unix/X${displayNumber}`); i++) await delay(100);
  assert(existsSync(`/tmp/.X11-unix/X${displayNumber}`));
  const html = `<!doctype html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Lisa D2 — contrôle du viewer mobile</title>
  <style>body{margin:0;background:#f6eddf;color:#443c34;font:16px sans-serif}h1{font-size:20px;margin:20px}canvas{display:block;width:412px;height:800px}p{margin:20px}</style>
  <h1>Lisa D2</h1><canvas id="avatar"></canvas><p>Contrôle du salut dans le viewer mobile.</p>
  <script type="module">
  import {createViewer} from '/viewer.bundle.js';
  window.fallbacks=[];
  window.viewer=await createViewer({canvas:document.querySelector('canvas'),modelUrl:location.origin+'/lisa.glb',signal:new AbortController().signal,
    readState:()=>({visible:true,streaming:false,assistant:'companion'}),onFallback:reason=>window.fallbacks.push(reason)});
  </script></html>`;
  const resources = new Map([
    ['/', [Buffer.from(html), 'text/html; charset=utf-8']],
    ['/viewer.bundle.js', [await readFile(join(mobileRoot, 'src/server/mobile/lisa-3d/viewer.bundle.js')), 'text/javascript']],
    ['/lisa.glb', [await readFile(glb), 'model/gltf-binary']],
    ['/favicon.ico', [Buffer.alloc(0), 'image/x-icon']],
  ]);
  server = createServer((request, response) => {
    const entry = resources.get(request.url);
    response.writeHead(entry ? 200 : 404, { 'Content-Type': entry?.[1] || 'text/plain', 'Cache-Control': 'no-store' });
    response.end(entry?.[0] || 'Not found');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${server.address().port}`;
  browser = await chromium.launch({ executablePath: '/opt/google/chrome/chrome', headless: false, chromiumSandbox: true,
    ignoreDefaultArgs: ['--enable-unsafe-swiftshader', '--unsafely-disable-devtools-self-xss-warnings'],
    args: ['--use-angle=swiftshader'], env: { ...process.env, DISPLAY: display, XAUTHORITY: auth, TMPDIR: temporary } });
  evidence.browser = browser.version();
  const context = await browser.newContext({ viewport: evidence.viewport, deviceScaleFactor: 1, isMobile: true, hasTouch: true });
  const page = await context.newPage();
  page.on('pageerror', error => evidence.errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') evidence.errors.push(message.text()); });
  page.on('request', request => evidence.requests.push(new URL(request.url()).pathname));
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.goto(origin);
  await page.waitForFunction(() => window.viewer?.stats.ready, { timeout: 30000 });
  await page.waitForFunction(() => window.viewer.stats.greetingTime >= 1.15, { timeout: 15000 });
  evidence.greeting = await page.evaluate(() => ({ ...window.viewer.stats, fallbacks: window.fallbacks }));
  await page.screenshot({ path: join(out, 'mobile-salut.png') });
  await page.waitForFunction(() => window.viewer.stats.greetingTime >= 4, { timeout: 20000 });
  evidence.returned = await page.evaluate(() => ({ ...window.viewer.stats, fallbacks: window.fallbacks }));
  await page.screenshot({ path: join(out, 'mobile-repos.png') });
  assert(evidence.greeting.frames > 0 && evidence.greeting.greeting);
  assert(evidence.returned.greetingTime === 4);
  assert(evidence.errors.length === 0, evidence.errors.join('\n'));
  assert(evidence.returned.fallbacks.length === 0);
  await page.evaluate(() => window.viewer.dispose());
  evidence.disposed = true;
} finally {
  if (browser) await browser.close();
  if (server) await new Promise(resolve => server.close(resolve));
  if (xvfb) {
    const stopped = new Promise(resolve => xvfb.once('exit', resolve));
    xvfb.kill('SIGTERM');
    await stopped;
    evidence.xvfbStopped = true;
  }
  await rm(temporary, { recursive: true, force: true });
  if (previousTmpdir === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = previousTmpdir;
  evidence.temporaryRemoved = !existsSync(temporary);
  await writeFile(join(out, 'mobile.json'), JSON.stringify(evidence, null, 2) + '\n');
}
console.log(JSON.stringify({ verdict: 'PASS', ...evidence }));
