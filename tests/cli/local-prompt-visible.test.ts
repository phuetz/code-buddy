import { afterEach, describe, expect, it, vi } from 'vitest';
import { startHeadlessPromptProgress } from '../../src/cli/headless-prompt-progress.js';

afterEach(() => vi.useRealTimers());

describe('local prompt progress', () => {
  it('shows the local prompt and its token count immediately, then keeps a single generation line while output is buffered', () => {
    vi.useFakeTimers(); const write = vi.fn();
    const progress = startHeadlessPromptProgress({ env: { CODEBUDDY_HEADLESS: 'true', CODEBUDDY_PROVIDER: 'ollama' }, stdout: { isTTY: true }, stderr: { write }, inputTokens: 2048 });
    expect(write).toHaveBeenCalledWith(expect.stringContaining('Evaluating local prompt'));
    expect(write).toHaveBeenCalledWith(expect.stringContaining('2048 input tokens'));
    progress.onFirstToken();
    vi.advanceTimersByTime(20000);
    expect(write).toHaveBeenLastCalledWith(expect.stringContaining('Generating response'));
    expect(write.mock.calls.every(([line]) => !String(line).includes('\n'))).toBe(true);
    progress.stop();
  });
  it('does not label a cloud request as local prompt evaluation', () => {
    vi.useFakeTimers(); const write = vi.fn();
    const progress = startHeadlessPromptProgress({ env: { CODEBUDDY_HEADLESS: 'true', CODEBUDDY_PROVIDER: 'openai' }, stdout: { isTTY: true }, stderr: { write } });
    vi.advanceTimersByTime(20000); progress.stop(); expect(write).not.toHaveBeenCalled();
  });
});
