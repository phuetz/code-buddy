import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  formatWhoamiStatus,
  WHOAMI_LINES_KEPT_WHEN_CHATGPT_REFRESH_FAILS,
  whoamiLinesAfterChatGptRefreshFailure,
} from '../../src/commands/whoami-status.js';
import { getXaiAuthFilePath } from '../../src/providers/xai-oauth.js';

const XAI_SECRET_SENTINEL = 'xai-secret-sentinel-do-not-print';

function xaiAuthFile(): string {
  return getXaiAuthFilePath();
}

function removeXaiAuthFile(): void {
  const file = xaiAuthFile();
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    /* absent */
  }
  fs.rmSync(file, { force: true });
}

afterEach(() => {
  vi.restoreAllMocks();
  removeXaiAuthFile();
});

describe('whoami status', () => {
  it('mentions an onboarded local provider instead of implying nothing is configured', () => {
    const lines = formatWhoamiStatus({
      chatgpt: null,
      local: { provider: 'ollama', model: 'gemma4-moe-rag:latest', baseURL: 'http://127.0.0.1:11434/v1' },
    });
    expect(lines.some((line) => /ChatGPT: not connected/.test(line))).toBe(true);
    expect(lines.join('\n')).toMatch(/Local: ollama/i);
    expect(lines.join('\n')).toContain('gemma4-moe-rag:latest');
    expect(lines.join('\n')).not.toMatch(/nothing is configured|no provider/i);
  });

  it('stays honest when neither ChatGPT nor a local provider is configured', () => {
    const lines = formatWhoamiStatus({ chatgpt: null, local: null });
    expect(lines).toEqual([
      'ChatGPT: not connected (run `buddy login` to authenticate)',
      'xAI: not connected (run `buddy login xai` to authenticate)',
    ]);
  });

  it('appends provider health lines when supplied', () => {
    const lines = formatWhoamiStatus({
      chatgpt: null,
      local: null,
      providerHealth: ['Provider health:', '  chatgpt: quota_exhausted (reset dans 19 h)'],
    });
    expect(lines.join('\n')).toContain('chatgpt: quota_exhausted');
  });

  it('reports xAI from the auth file presence and never reads its contents', () => {
    const file = xaiAuthFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `not-json ${XAI_SECRET_SENTINEL}`, { mode: 0o000 });
    const readFileSync = vi.spyOn(fs, 'readFileSync');
    const text = formatWhoamiStatus({ chatgpt: null, local: null }).join('\n');
    expect(text).toContain('xAI: connected');
    expect(text).not.toContain(XAI_SECRET_SENTINEL);
    const readPaths = readFileSync.mock.calls.map((call) => String(call[0]));
    expect(readPaths.some((readPath) => readPath.endsWith('xai-auth.json'))).toBe(false);
  });

  it('says xAI is not connected when the auth file is absent', () => {
    removeXaiAuthFile();
    const text = formatWhoamiStatus({ chatgpt: null, local: null }).join('\n');
    expect(text).toContain('xAI: not connected (run `buddy login xai` to authenticate)');
  });

  it('keeps the xAI line when a ChatGPT refresh failure already printed its own block', () => {
    expect([...WHOAMI_LINES_KEPT_WHEN_CHATGPT_REFRESH_FAILS]).toEqual(['Local:', 'xAI:']);
    const file = xaiAuthFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'present-but-unread', { mode: 0o600 });
    const kept = whoamiLinesAfterChatGptRefreshFailure(
      formatWhoamiStatus({
        chatgpt: null,
        local: { provider: 'ollama', model: 'fixture-model' },
      }),
    );
    expect(kept).toEqual(['xAI: connected', 'Local: ollama · fixture-model']);
  });
});
