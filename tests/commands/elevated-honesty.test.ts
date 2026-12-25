import { describe, expect, it } from 'vitest';
import { dispatchSlashPrompt } from '../../src/commands/headless-slash.js';
import { getElevatedMode, resetElevatedMode } from '../../src/elevated-mode/index.js';

describe('/elevated honesty', () => {
  it('refuses activation when elevation does not control execution gates', async () => {
    resetElevatedMode();
    const result = await dispatchSlashPrompt('/elevated on');
    expect(result?.failed).toBe(true);
    expect(result?.output).toMatch(/unavailable/i);
    expect(getElevatedMode().isElevated()).toBe(false);
  });
});
