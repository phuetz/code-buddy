import { afterEach, describe, expect, it, vi } from 'vitest';
import { createUpdateCommand } from '../../src/commands/update.js';
import { UpdateChannelManager } from '../../src/utils/session-enhancements.js';

describe('buddy update --channel', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    UpdateChannelManager.resetInstance();
  });

  it('says that the channel only applies to this run, because it is not saved', async () => {
    const lines: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    });

    await createUpdateCommand().parseAsync(['--channel', 'beta', '--dry-run'], { from: 'user' });

    const output = lines.join('\n');
    expect(output).toContain('Channel: beta');
    expect(output).toContain('this run only (not saved)');
    expect(output).not.toContain('channel switched');
  });
});
