import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'child_process';
import { typeUnicodeOnLinux } from '../../src/desktop-automation/linux-text-input.js';

vi.mock('child_process', () => ({ execFileSync: vi.fn(), execSync: vi.fn(), exec: vi.fn() }));

// Measured 2026-11-09 with xdotool 3.20160805.1 (Ubuntu/Debian) on Xvfb:
// `xdotool type --delay D` costs about D/2 per character (62 ms/char at 120 ms,
// 123 ms/char at 240 ms). End to end, the real helper typed 1 500 chars in 92.9 s
// (OK) and was killed with ETIMEDOUT/SIGTERM at 120.1 s for 2 100 chars.
// The lower bound used below (length x delay / 2) is therefore the measured cost,
// not the doubled estimate.
describe('Linux Unicode typing: xdotool gets enough time for the whole text', () => {
  const platform = process.platform;
  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    vi.mocked(execFileSync).mockReset().mockReturnValue('');
  });
  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: platform });
  });

  it('a 2 100-character accented text is typed whole, each xdotool call given at least its measured typing time', () => {
    const text = 'é' + 'a'.repeat(2099);
    expect(typeUnicodeOnLinux(text)).toBe(true);

    const calls = vi.mocked(execFileSync).mock.calls;
    expect(calls.length).toBeGreaterThan(0);
    let typed = '';
    for (const [file, args, options] of calls) {
      expect(file).toBe('xdotool');
      const argv = args as string[];
      const delay = Number(argv[argv.indexOf('--delay') + 1]);
      const opts = options as { input: string; timeout: number };
      typed += opts.input;
      const measuredLowerBound = opts.input.length * (delay / 2);
      expect(opts.timeout, `timeout for ${opts.input.length} chars at --delay ${delay}`).toBeGreaterThanOrEqual(
        measuredLowerBound,
      );
    }
    // Whether the fix chunks the text or scales the timeout, all of it is typed.
    expect(typed).toBe(text);
  });
});
