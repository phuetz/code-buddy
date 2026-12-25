import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  formatHeadlessPromptProgress,
  shouldShowHeadlessPromptProgress,
  startHeadlessPromptProgress,
} from '../../src/cli/headless-prompt-progress.js';

describe('headless prompt progress', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('is silent without a TTY, without -p, or with --quiet', () => {
    const env = { CODEBUDDY_HEADLESS: 'true' };
    expect(shouldShowHeadlessPromptProgress(env, { isTTY: true })).toBe(true);
    expect(shouldShowHeadlessPromptProgress(env, { isTTY: false })).toBe(false);
    expect(shouldShowHeadlessPromptProgress({}, { isTTY: true })).toBe(false);
    expect(shouldShowHeadlessPromptProgress(
      { CODEBUDDY_HEADLESS: 'true', CODEBUDDY_QUIET: 'true' },
      { isTTY: true },
    )).toBe(false);
  });

  it('formats the wait line with elapsed seconds', () => {
    expect(formatHeadlessPromptProgress(10)).toBe('\r\x1b[2KEvaluating prompt… (10 s)');
  });

  it('keeps reporting while headless output buffers the response after the first token', () => {
    vi.useFakeTimers();
    const writes: string[] = [];
    const progress = startHeadlessPromptProgress({
      env: { CODEBUDDY_HEADLESS: 'true', CODEBUDDY_PROVIDER: 'ollama' },
      stdout: { isTTY: true },
      stderr: { write: (chunk) => { writes.push(chunk); } },
      intervalMs: 10_000,
    });
    vi.advanceTimersByTime(9_999);
    expect(writes).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(writes).toEqual(['\r\x1b[2KEvaluating prompt… (10 s)']);
    vi.advanceTimersByTime(10_000);
    expect(writes).toEqual([
      '\r\x1b[2KEvaluating prompt… (10 s)',
      '\r\x1b[2KEvaluating prompt… (20 s)',
    ]);
    progress.onFirstToken();
    vi.advanceTimersByTime(20_000);
    expect(writes).toContain('\r\x1b[2KGenerating response… (30 s)');
    expect(writes).toContain('\r\x1b[2KGenerating response… (40 s)');
    progress.stop();
    expect(writes.at(-1)).toBe('\r\x1b[2K');
    const stoppedLength = writes.length;
    vi.advanceTimersByTime(180_000);
    expect(writes).toHaveLength(stoppedLength);
    progress.stop();
    expect(writes).toHaveLength(stoppedLength);
  });
});
