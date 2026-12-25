// Real PWA + local LLM + local TTS. No test hooks or simulated WS responses.
// Run with an isolated HOME; see docs/mobile-lisa-3d.md for the exact command.
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHmac, randomBytes } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import { assessMeasuredFallback, observeRendering, startRenderingLoad, stopRenderingLoad } from '../helpers/mobile-lisa-3d-probe.mjs';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const qa = resolve(process.env.LISA_QA_DIR || join(repo, '_qa/lisa-3d'));
const out = resolve(process.env.LISA_QA_OUT || join(qa, 'proofs'));
process.env.TMPDIR = join(qa, 'tmp');
await mkdir(out, { recursive: true });
await mkdir(join(qa, 'tmp'), { recursive: true });
const children = [];
const errors = [];
const evidence = { platform: process.platform, viewport: { width: 412, height: 915 }, cpuThrottle: 4, checks: [], errors };
const delay = ms => new Promise(r => setTimeout(r, ms));
let browser;
let session;
let secret;
let captureTimer;
let sampling;
let capturePending = false;
let recording = false;
const captures = [];
let audioStart = 0;
let audioBytes;
const safeEnv = {
  PATH: process.env.PATH, HOME: process.env.HOME,
  XDG_CONFIG_HOME: join(process.env.HOME, '.config'), XDG_CACHE_HOME: join(process.env.HOME, '.cache'),
  TMPDIR: join(qa, 'tmp'), LANG: 'C.UTF-8',
};
function child(command, args, env = safeEnv) {
  const proc = spawn(command, args, { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  children.push(proc);
  // Avoid putting generated JWTs, audio base64, or ambient credentials in logs.
  proc.stdout.on('data', () => {});
  proc.stderr.on('data', () => {});
  return proc;
}
async function stopChild(proc) {
  if (proc.exitCode === null && proc.signalCode === null) {
    await new Promise(resolveExit => {
      const force = setTimeout(() => {
        try { process.kill(-proc.pid, 'SIGKILL'); } catch { /* Already exited. */ }
      }, 2000);
      proc.once('close', () => { clearTimeout(force); resolveExit(); });
      try { process.kill(-proc.pid, 'SIGTERM'); } catch { /* Close event follows exit. */ }
    });
  }
  return { pid: proc.pid, exited: proc.exitCode !== null || proc.signalCode !== null };
}
function encode(value) { return Buffer.from(JSON.stringify(value)).toString('base64url'); }
async function freePort() {
  const server = createServer();
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  await new Promise(r => server.close(r));
  return port;
}
function snapshot(page) { return page.evaluate(() => window.CodeBuddyLisa3D.snapshot()); }
async function enable(page) {
  await page.locator('#settings-btn').click();
  await page.locator('#lisa-3d-toggle').check();
  await page.locator('#settings-modal button[value=close]').click();
  await page.waitForFunction(() => window.CodeBuddyLisa3D.snapshot().ready || window.CodeBuddyLisa3D.snapshot().failed, null, { timeout: 30000 });
}

try {
  if (process.env.LISA_QA_SESSION) session = JSON.parse(await readFile(process.env.LISA_QA_SESSION, 'utf8'));
  else {
    assert(safeEnv.HOME.includes('_qa'), 'Use an isolated QA HOME');
    const displayFile = join(qa, 'display.txt');
    const auth = join(qa, 'xauthority');
    let displayNumber = 170;
    while (existsSync(`/tmp/.X11-unix/X${displayNumber}`) || existsSync(`/tmp/.X${displayNumber}-lock`)) displayNumber++;
    const display = ':' + displayNumber;
    const cookie = randomBytes(16).toString('hex');
    await writeFile(auth, '', { mode: 0o600 });
    execFileSync('xauth', ['-f', auth, 'add', display, '.', cookie], { env: safeEnv });
    child('Xvfb', [display, '-screen', '0', '640x1024x24', '-nolisten', 'tcp', '-auth', auth]);
    await writeFile(displayFile, display);
    secret = randomBytes(64).toString('hex');
    const port = await freePort();
    const payload = encode({ alg: 'HS256', typ: 'JWT' }) + '.' + encode({
      sub: 'qa-synthetic-lisa', scopes: ['chat', 'chat:stream', 'sessions', 'tools'],
      iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const token = payload + '.' + createHmac('sha256', secret).update(payload).digest('base64url');
    const env = { ...safeEnv, JWT_SECRET: secret, HOST: '127.0.0.1', DO_NOT_TRACK: '1',
      CODEBUDDY_MOBILE_PWA: 'true', CODEBUDDY_MOBILE_LISA_3D: 'true',
      CODEBUDDY_PROVIDER: 'ollama', OLLAMA_HOST: process.env.LISA_QA_OLLAMA || 'http://127.0.0.1:11434',
      GROK_MODEL: process.env.LISA_QA_MODEL || 'qwen3:4b-instruct', CODEBUDDY_LOCAL_ONLY: 'true',
      CODEBUDDY_LISA_SELFIE: 'false', CODEBUDDY_COMPANION_RELATIONAL: 'false',
      CODEBUDDY_COMPANION_CORE: 'false', CODEBUDDY_COMPANION_TOOLS_ENABLED: 'false',
      CODEBUDDY_TTS_ENGINE: 'piper', CODEBUDDY_POCKET_SERVER: 'false',
      CODEBUDDY_PIPER_BIN: process.env.CODEBUDDY_PIPER_BIN || 'piper',
      CODEBUDDY_PIPER_VOICE: process.env.CODEBUDDY_PIPER_VOICE,
    };
    const command = process.env.LISA_QA_BUILT === 'true' ? process.execPath : join(repo, 'node_modules/.bin/tsx');
    const entry = process.env.LISA_QA_BUILT === 'true' ? join(repo, 'dist/index.js') : join(repo, 'src/index.ts');
    child(command, [entry, 'server', '--host', '127.0.0.1', '--port', String(port)], env);
    session = { port, token, display, xauthority: auth };
  }
  const origin = `http://127.0.0.1:${session.port}`;
  let healthy = false;
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(origin + '/api/health')).ok) { healthy = true; break; } } catch { /* Booting. */ }
    await delay(250);
  }
  assert(healthy, 'Real server did not start');
  browser = await chromium.launch({
    headless: false, chromiumSandbox: true,
    executablePath: process.env.LISA_QA_CHROME || '/opt/google/chrome/chrome',
    ignoreDefaultArgs: ['--enable-unsafe-swiftshader', '--unsafely-disable-devtools-self-xss-warnings'],
    args: ['--use-angle=swiftshader'],
    env: { ...safeEnv, DISPLAY: session.display, XAUTHORITY: session.xauthority },
  });
  evidence.browser = browser.version();
  async function open({ weak = false, sw = false, throttle = 4 } = {}) {
    const context = await browser.newContext({ viewport: evidence.viewport, deviceScaleFactor: 1, isMobile: true, hasTouch: true, serviceWorkers: sw ? 'allow' : 'block' });
    await context.addInitScript(({ token, weak }) => {
      sessionStorage.setItem('codebuddy_mobile_token', token);
      if (weak) Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 2 });
    }, { token: session.token, weak });
    const page = await context.newPage();
    const requests = [];
    page.on('request', r => { requests.push(new URL(r.url()).pathname); });
    page.on('pageerror', e => errors.push(e.message));
    page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate: throttle });
    await page.goto(origin + '/__codebuddy__/mobile/');
    await page.waitForFunction(() => window.CodeBuddyMobile?.state.connected, null, { timeout: 20000 });
    return { context, page, cdp, requests };
  }

  const main = await open();
  const { page } = main;
  await delay(700);
  assert(!main.requests.some(p => /viewer.bundle|\.glb/.test(p)), '3D downloaded before activation');
  evidence.checks.push('No viewer/model download before the user setting');
  const wsFrames = [];
  page.on('websocket', () => {});
  // The connection already exists; inspect its live input without replacing it.
  await page.evaluate(() => {
    window.__lisaQaFrames = [];
    window.CodeBuddyMobile.state.ws.addEventListener('message', event => {
      const data = JSON.parse(event.data);
      if (data.type === 'audio') {
        window.__lisaQaAudio = data.payload;
        window.__lisaQaFrames.push({ type: 'audio', mimeType: data.payload.mimeType, bytes: Math.floor(data.payload.data.length * .75) });
      } else if (/^(ack|stream_start|stream_chunk|stream_end|chat_response|error)$/.test(data.type)) window.__lisaQaFrames.push(data);
    });
  });
  await enable(page);
  assert((await snapshot(page)).ready, 'Model failed to display');
  // A completed GPU render precedes the controller's CSS fade-in. Wait for
  // opaque pixels and a useful point of the real greeting clip before proof.
  await page.waitForFunction(() => {
    const view = window.CodeBuddyLisa3D.snapshot();
    const canvas = document.getElementById('lisa-3d-canvas');
    return view.ready && view.greeting && view.greetingTime >= 1.2 && Number(getComputedStyle(canvas).opacity) >= .99;
  }, null, { timeout: 10000 });
  evidence.greeting = { ...await snapshot(page), opacity: await page.locator('#lisa-3d-canvas').evaluate(canvas => getComputedStyle(canvas).opacity) };
  evidence.pageIdentity = { title: await page.title(), path: new URL(page.url()).pathname };
  assert.match(evidence.pageIdentity.title, /Lisa|Code Buddy/i);
  assert.equal(evidence.pageIdentity.path, '/__codebuddy__/mobile/');
  assert(await page.locator('#message-input').isVisible(), 'Composer not visible');
  await page.screenshot({ path: join(out, '01-salut.png') });
  const samples = [];
  sampling = setInterval(async () => { try { samples.push({ at: Date.now(), ...await snapshot(page) }); } catch { /* Page closing. */ } }, 60);
  await delay(13500);
  clearInterval(sampling);
  evidence.performance = await snapshot(page);
  evidence.performance.samples = samples;
  evidence.resources = await page.evaluate(() => performance.getEntriesByType('resource').filter(r => r.name.includes('/lisa-3d/')).map(r => ({ path: new URL(r.name).pathname, transferred: r.transferSize, decodedBytes: r.decodedBodySize, durationMs: r.duration })));
  assert(samples.some(s => s.greeting), 'Greeting not played');
  assert(samples.some(s => s.blink > .3), 'No resting blink');
  assert(Math.max(...samples.map(s => s.breathing)) - Math.min(...samples.map(s => s.breathing)) > .008, 'No breathing');
  assert(!evidence.performance.failed && evidence.performance.fps >= 12, 'Phone profile fell below the retained rendering budget');
  evidence.checks.push('Greeting, breathing, blink and measured rendering on CPU ×4');
  await page.locator('#settings-btn').click();
  await page.locator('#voice-reply-toggle').check();
  await page.locator('#settings-modal button[value=close]').click();
  await page.locator('#lisa-3d-zoom').click();

  const frameDir = join(qa, 'frames');
  await mkdir(frameDir, { recursive: true });
  recording = true;
  captureTimer = setInterval(async () => {
    if (capturePending || !recording) return;
    capturePending = true;
    try {
      const at = Date.now();
      const file = join(frameDir, `frame-${String(captures.length).padStart(5, '0')}.png`);
      await page.screenshot({ path: file }); captures.push({ at, file });
    } finally { capturePending = false; }
  }, 140);
  await page.locator('#message-input').fill('Coucou Lisa ! Propose-moi une petite promenade imaginaire dans un jardin, en deux phrases.');
  await page.locator('#send-btn').click();
  await page.waitForFunction(() => window.CodeBuddyMobile.state.streaming, null, { timeout: 15000 });
  await delay(300);
  evidence.thinking = await snapshot(page);
  await page.screenshot({ path: join(out, '02-reflexion.png') });
  assert(evidence.thinking.thinking, 'Thinking gesture not connected to the real turn');
  await page.waitForFunction(() => Boolean(window.__lisaQaAudio), null, { timeout: 180000 });
  const audio = await page.evaluate(() => ({ ...window.__lisaQaAudio, frames: window.__lisaQaFrames, messages: window.CodeBuddyMobile.getMessages().map(m => ({ role: m.role, text: m.text })) }));
  wsFrames.push(...audio.frames);
  evidence.conversation = audio.messages;
  evidence.websocket = wsFrames;
  audioBytes = Buffer.from(audio.data, 'base64');
  await writeFile(join(qa, 'voice.ogg'), audioBytes);
  await page.locator('.voice-play').last().click();
  audioStart = Date.now();
  const speechSamples = [];
  for (let i = 0; i < 200; i++) {
    const value = await snapshot(page);
    speechSamples.push(value);
    if (value.mouth > .15 && !evidence.speechScreenshot) {
      evidence.speechScreenshot = true;
      await page.screenshot({ path: join(out, '03-voix.png') });
    }
    if (i > 15 && await page.evaluate(() => window.CodeBuddyMobile.state.playingAudio?.ended)) break;
    await delay(70);
  }
  evidence.speech = { bytes: audioBytes.length, mimeType: audio.mimeType, samples: speechSamples };
  assert(speechSamples.some(s => s.audioRms > .02 && s.mouth > .1 && s.audioTime > 0), 'Mouth is not driven by playing TTS');
  await delay(500);
  assert((await snapshot(page)).mouth < .01, 'Mouth did not close at the end of audio');
  evidence.checks.push('Real local LLM turn and local TTS, RMS-driven mouth and silent closure');
  recording = false; clearInterval(captureTimer);
  while (capturePending) await delay(30);
  const concat = captures.map((c, i) => `file '${c.file}'\nduration ${((captures[i + 1]?.at || c.at + 140) - c.at) / 1000}`).join('\n');
  await writeFile(join(qa, 'frames.txt'), concat + `\nfile '${captures.at(-1).file}'\n`);
  const audioOffset = Math.max(0, (audioStart - captures[0].at) / 1000);
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', join(qa, 'frames.txt'), '-itsoffset', String(audioOffset), '-i', join(qa, 'voice.ogg'), '-map', '0:v', '-map', '1:a', '-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-r', '30', '-c:a', 'aac', '-movflags', '+faststart', join(out, 'conversation-lisa-3d.mp4')]);
  evidence.video = { capturedFrames: captures.length, durationSeconds: (captures.at(-1).at - captures[0].at) / 1000, audioOffsetSeconds: audioOffset };
  await page.locator('.voice-play').last().click();
  await page.waitForFunction(() => window.CodeBuddyLisa3D.snapshot().audioRms > .02);
  await page.locator('#lisa-3d-close').click();
  assert(!(await snapshot(page)).enabled);
  const t0 = await page.evaluate(() => window.CodeBuddyMobile.state.playingAudio.currentTime);
  await delay(600);
  assert(await page.evaluate(t => window.CodeBuddyMobile.state.playingAudio.currentTime > t + .2 && !window.CodeBuddyMobile.state.playingAudio.paused, t0), 'Disabling 3D interrupted TTS');
  await enable(page);
  await page.waitForFunction(() => window.CodeBuddyLisa3D.snapshot().audioRms > .02, null, { timeout: 7000 });
  evidence.checks.push('Toggling 3D during the same TTS clip preserves playback and reconnects its analyser');
  await page.locator('[data-section="album-section"]').click();
  await delay(400);
  const paused = await snapshot(page);
  await delay(500);
  assert((await snapshot(page)).frames <= paused.frames + 1, 'Hidden 3D kept rendering');
  await page.locator('[data-section="chat-section"]').click();
  await delay(300);
  assert((await snapshot(page)).frames > paused.frames, '3D did not resume');
  evidence.checks.push('Hidden chat pauses rendering and returns to the same viewer');
  await page.locator('#lisa-3d-close').click();
  await page.reload();
  await page.waitForFunction(() => window.CodeBuddyMobile?.state.connected);
  assert(!(await snapshot(page)).enabled, 'Setting did not persist off');
  evidence.checks.push('2D setting persists after reload');
  await main.context.close();

  const weak = await open({ weak: true });
  await enable(weak.page);
  evidence.weak = await snapshot(weak.page);
  assert(evidence.weak.failed);
  assert(!weak.requests.some(p => /viewer.bundle|\.glb/.test(p)), 'Weak device downloaded 3D');
  await weak.page.screenshot({ path: join(out, '04-repli-2d.png') });
  await weak.context.close();
  evidence.checks.push('Two-core phone falls back before downloading the viewer or model');

  const loss = await open({ sw: true, throttle: 1 });
  await enable(loss.page);
  await loss.page.waitForFunction(() => navigator.serviceWorker.controller !== null, null, { timeout: 20000 });
  evidence.serviceWorker = await loss.page.evaluate(async () => {
    const names = await caches.keys();
    const urls = [];
    for (const name of names) for (const request of await (await caches.open(name)).keys()) urls.push(new URL(request.url).pathname);
    return { names, urls };
  });
  assert(!evidence.serviceWorker.urls.some(p => p.includes('/lisa-3d/') || p.endsWith('/index.html') || p === '/__codebuddy__/mobile/'));
  await loss.page.evaluate(() => document.getElementById('lisa-3d-canvas').getContext('webgl2').getExtension('WEBGL_lose_context').loseContext());
  await loss.page.waitForFunction(() => window.CodeBuddyLisa3D.snapshot().failed);
  evidence.contextLoss = await snapshot(loss.page);
  assert(await loss.page.locator('#message-input').isEnabled());
  await loss.context.close();
  evidence.checks.push('Context loss falls back and keeps the composer; service worker caches no 3D or enabled shell');
  if (process.env.LISA_QA_SLOW === 'true') {
    const naturalCpu = Number(process.env.LISA_QA_NATURAL_CPU || 100);
    assert(Number.isFinite(naturalCpu) && naturalCpu >= 1 && naturalCpu <= 100, 'Invalid QA CPU multiplier');
    const natural = await open({ throttle: 1 });
    try {
      await enable(natural.page);
      await natural.cdp.send('Emulation.setCPUThrottlingRate', { rate: naturalCpu });
      const observed = await observeRendering(natural.page);
      evidence.naturalSlow = { cpuThrottle: naturalCpu, ...assessMeasuredFallback(observed) };
    } finally { await natural.context.close(); }

    // CDP ×100 is hardware-dependent. Exercise the actual policy separately
    // with bounded, real main-thread work, without editing the product's clock,
    // frame counter, threshold, or fallback state.
    const loaded = await open({ throttle: 1 });
    try {
      await enable(loaded.page);
      await startRenderingLoad(loaded.page);
      try {
        const observed = await observeRendering(loaded.page);
        evidence.loadedSlow = assessMeasuredFallback(observed, { requireSlow: true });
        evidence.slow = observed;
        assert((await loaded.page.locator('#lisa-3d-caption').textContent()).includes('fluide'));
        assert(await loaded.page.locator('#message-input').isEnabled());
        await loaded.page.screenshot({ path: join(out, '05-repli-cadence.png') });
      } finally { evidence.loadCleanup = await stopRenderingLoad(loaded.page); }
    } finally { await loaded.context.close(); }
    evidence.checks.push('CPU multiplier is judged only from observed FPS windows; bounded real load verifies fallback');
  }
  assert.equal(errors.length, 0, 'Browser errors were captured');
  evidence.verdict = 'PASS';
  console.log(JSON.stringify({ verdict: evidence.verdict, browser: evidence.browser, fps: evidence.performance.fps, displayMs: evidence.performance.displayMs, checks: evidence.checks }, null, 2));
} catch (error) {
  evidence.verdict = 'FAIL'; evidence.failure = error.stack;
  console.error(error.message); process.exitCode = 1;
} finally {
  recording = false; clearInterval(captureTimer); clearInterval(sampling);
  await browser?.close();
  evidence.cleanup = [];
  for (const proc of children.reverse()) {
    evidence.cleanup.push(await stopChild(proc));
  }
  if (children.length) await rm(join(qa, 'xauthority'), { force: true });
  await writeFile(join(out, 'mesures-reelles.json'), JSON.stringify(evidence, null, 2) + '\n');
  await rm(join(qa, 'frames'), { recursive: true, force: true });
  await rm(join(qa, 'voice.ogg'), { force: true });
  await rm(join(qa, 'frames.txt'), { force: true });
}
