import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { Logger, setInteractiveLogging } from '../../src/utils/logger.js';

afterEach(() => { setInteractiveLogging(false); vi.restoreAllMocks(); });

it('keeps background diagnostics in the file while Ink owns the terminal', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'buddy-interactive-log-'));
  const filename = join(directory, 'codebuddy.log');
  const output = vi.spyOn(console, 'error').mockImplementation(() => {});
  const log = new Logger({ logFile: filename, silent: false });
  const child = log.child('background');
  try {
    setInteractiveLogging(true);
    log.warn('Slow startup detected');
    child.info('tool completed', { priority: 'low', channel: 'cli' });
    await Promise.all([log.close(), child.close()]);
    expect(output).not.toHaveBeenCalled();
    const saved = readFileSync(filename, 'utf8');
    expect(saved).toContain('Slow startup detected');
    expect(saved).toContain('tool completed');
    expect(saved).toContain('"channel":"cli"');
    setInteractiveLogging(false);
    log.error('visible outside the conversation');
    expect(output).toHaveBeenCalledTimes(1);
  } finally {
    await Promise.all([log.close(), child.close()]);
    rmSync(directory, { recursive: true, force: true });
  }
});
