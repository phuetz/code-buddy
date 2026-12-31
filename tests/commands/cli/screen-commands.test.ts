import { describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { registerScreenCommands } from '../../../src/commands/cli/screen-commands.js';

const captureFrame = vi.hoisted(() => vi.fn());
vi.mock('../../../src/capture/screen-recorder.js', () => ({
  ScreenRecorder: class {
    captureFrame = captureFrame;
  },
}));

describe('screen capture region', () => {
  it('accepts the geometry format printed by list-windows', async () => {
    const program = new Command();
    program.exitOverride();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    registerScreenCommands(program);

    try {
      await program.parseAsync([
        'node',
        'test',
        'screen',
        'capture',
        '--region',
        '800x600+100+50',
      ]);
      expect(captureFrame).toHaveBeenCalledWith(
        expect.any(String),
        { region: { width: 800, height: 600, x: 100, y: 50 } },
      );
    } finally {
      logSpy.mockRestore();
    }
  });

  it('rejects malformed and zero-width regions', async () => {
    const program = new Command();
    program.exitOverride();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    registerScreenCommands(program);

    try {
      await expect(program.parseAsync(['node', 'test', 'screen', 'capture', '--region', 'bad-format']))
        .rejects.toThrow('invalid --region "bad-format"');
      await expect(program.parseAsync(['node', 'test', 'screen', 'capture', '--region', '0x100']))
        .rejects.toThrow('invalid --region "0x100" (width and height must be > 0)');
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
    }
  });
});
