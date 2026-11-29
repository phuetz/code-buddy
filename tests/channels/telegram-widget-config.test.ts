import { afterEach, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { deflateSync } from 'node:zlib';
import { loadTelegramWidgetsConfig } from '../../src/config/telegram-widgets.js';
const dirs: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
it('validates partial user overrides and protocol ceilings', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cb-widget-config-')); dirs.push(dir);
  const file = join(dir, 'widgets.json'); vi.stubEnv('CODEBUDDY_TELEGRAM_WIDGETS_CONFIG', file);
  writeFileSync(file, JSON.stringify({ updateIntervalMs: 2500 }));
  expect(loadTelegramWidgetsConfig().updateIntervalMs).toBe(2500);
  for (const value of [{ updateIntervalMs: 999 }, { htmlBytes: 32769 }, { stateBytes: 1025 }, { queryBytes: 65 }, { requestTimeoutMs: 15001 }, { unknown: true }]) {
    writeFileSync(file, JSON.stringify(value)); expect(() => loadTelegramWidgetsConfig()).toThrow();
  }
});
it('ships both templates within raw and zlib9 limits', () => {
  const c = loadTelegramWidgetsConfig();
  for (const html of [c.runHtml, c.approvalHtml]) {
    expect(Buffer.byteLength(html)).toBeLessThanOrEqual(c.htmlBytes);
    expect(deflateSync(html, { level: 9 }).length).toBeLessThanOrEqual(c.compressedBytes);
    expect(html).not.toMatch(/fetch\(|https?:|innerHTML|wallet/i);
  }
});
