/**
 * GK21 — real mini-app loop: app_server starts the tracked fixture, web_test
 * reports console errors + screenshot + assertions, occupied port is
 * refused, never DISPLAY=:10 / never a pre-existing browser.
 */
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeAll, afterAll, describe, expect, it, vi } from 'vitest';

vi.setConfig({ testTimeout: 60_000 });

import { WebTestTool } from '../../src/tools/registry/web-test-tool.js';
import { BrowserExecuteTool, resetMiscInstances } from '../../src/tools/registry/misc-tools.js';
import { getAppServerTool, resetAppServerTool } from '../../src/tools/app-server-tool.js';
import { resetDevOrigins } from '../../src/security/dev-origins.js';
import { resetProcessTool } from '../../src/tools/process-tool.js';
import { chromiumExecutableExists } from '../helpers/cifix2-dependencies.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const appCwd = path.join(repoRoot, 'tests/fixtures/gk21-app');

async function freePort(): Promise<number> {
  return await new Promise<number>((resolve) => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => {
      const port = (probe.address() as AddressInfo).port;
      probe.close(() => resolve(port));
    });
  });
}

describe.skipIf(!chromiumExecutableExists())('GK21 real mini-app (app_server + web_test)', () => {
  const webTest = new WebTestTool();
  const browser = new BrowserExecuteTool();
  let gk21Home: string | undefined;
  let savedDisplay: string | undefined;
  let savedWayland: string | undefined;
  let savedHome: string | undefined;
  let savedUserProfile: string | undefined;
  let savedPlaywrightBrowsers: string | undefined;

  beforeAll(() => {
    savedDisplay = process.env.DISPLAY;
    savedWayland = process.env.WAYLAND_DISPLAY;
    savedHome = process.env.HOME;
    savedUserProfile = process.env.USERPROFILE;
    savedPlaywrightBrowsers = process.env.PLAYWRIGHT_BROWSERS_PATH;
    delete process.env.DISPLAY;
    delete process.env.WAYLAND_DISPLAY;
    gk21Home = makeTmpDir('gk21-');
    process.env.HOME = gk21Home;
    process.env.USERPROFILE = gk21Home;
    // Reuse the already-installed Playwright cache; do not download, never Brave.
    if (!savedPlaywrightBrowsers) {
      process.env.PLAYWRIGHT_BROWSERS_PATH = path.join(savedHome || os.homedir(), '.cache/ms-playwright');
    }
  });

  afterAll(() => {
    if (savedDisplay === undefined) delete process.env.DISPLAY;
    else process.env.DISPLAY = savedDisplay;
    if (savedWayland === undefined) delete process.env.WAYLAND_DISPLAY;
    else process.env.WAYLAND_DISPLAY = savedWayland;
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = savedUserProfile;
    if (savedPlaywrightBrowsers === undefined) delete process.env.PLAYWRIGHT_BROWSERS_PATH;
    else process.env.PLAYWRIGHT_BROWSERS_PATH = savedPlaywrightBrowsers;
    removeTestDir(gk21Home);
  });

  afterEach(async () => {
    await browser.execute({ action: 'close' }).catch(() => {});
    await resetAppServerTool();
    resetMiscInstances();
    resetDevOrigins();
    resetProcessTool();
    const { resetBrowserManager, resetBrowserTool } = await import('../../src/browser-automation/index.js');
    resetBrowserTool();
    resetBrowserManager();
  });

  it('refuses to adopt a pre-existing service on the port', async () => {
    const existing = http.createServer((_q, s) => s.end('pre-existing-gk21'));
    await new Promise<void>((resolve) => existing.listen(0, '127.0.0.1', resolve));
    const port = (existing.address() as AddressInfo).port;
    try {
      const result = await getAppServerTool().start({
        command: 'node server.mjs',
        env: { PORT: String(port + 1) },
        url: `http://127.0.0.1:${port}/`,
        cwd: appCwd,
      });
      expect(result.success).toBe(false);
      expect(result.error).toContain('already in use');
      expect(result.error).toMatch(/refuses to adopt|pre-existing/i);
    } finally {
      await new Promise<void>((resolve) => existing.close(() => resolve()));
    }
  });

  it('starts the mini-app, fails web_test on the voluntary console error, passes about after navigate, keeps a screenshot file', async () => {
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    const started = await getAppServerTool().start({
      command: 'node server.mjs',
      env: { PORT: String(port) },
      url: `${base}/`,
      cwd: appCwd,
      timeoutMs: 15_000,
    });
    expect(started.success, started.error).toBe(true);
    expect(started.output).toContain('Dev server ready');

    const home = await webTest.execute({
      url: `${base}/`,
      assertions: [
        { type: 'text', value: 'GK21 Mini App' },
        { type: 'selector', value: '#greet-form' },
        { type: 'title', value: 'GK21 Mini App' },
      ],
    });
    expect(home.success, home.error).toBe(true);
    const homeData = home.data as {
      passed: boolean;
      consoleErrorCount: number;
      screenshotPath?: string;
    };
    expect(homeData.passed).toBe(false);
    expect(homeData.consoleErrorCount).toBeGreaterThan(0);
    expect(home.output).toContain('FAILED');
    expect(home.output).toContain('GK21 voluntary console error');
    expect(home.output).toContain('Server logs (app_server)');
    expect(home.output).toContain('GK21 hit');
    expect(homeData.screenshotPath).toBeTruthy();
    expect(path.dirname(homeData.screenshotPath!)).toBe(path.join(gk21Home!, '.codebuddy', 'browser-screenshots'));
    expect(fs.existsSync(homeData.screenshotPath as string), `missing screenshot ${homeData.screenshotPath}`).toBe(
      true,
    );

    const about = await webTest.execute({
      url: `${base}/`,
      steps: [{ action: 'click', selector: '#nav-about' }, { action: 'wait', ms: 400 }],
      assertions: [
        { type: 'text', value: 'You navigated here' },
        { type: 'title', value: 'About GK21' },
        { type: 'selector', value: '#about-heading' },
      ],
      allowConsoleErrors: true,
    });
    expect(about.success, about.error).toBe(true);
    expect((about.data as { passed: boolean }).passed).toBe(true);
    expect(about.output).toContain('PASSED');
    expect(about.output).toContain('✓ step 1 click "#nav-about"');
    const aboutShot = (about.data as { screenshotPath?: string }).screenshotPath;
    expect(aboutShot).toBeTruthy();
    expect(path.dirname(aboutShot!)).toBe(path.join(gk21Home!, '.codebuddy', 'browser-screenshots'));
    expect(fs.existsSync(aboutShot as string)).toBe(true);
  });
});
