import { spawnSync } from 'child_process';

jest.mock('child_process', () => ({
  spawnSync: jest.fn(),
}));

import { handleTest } from '../../src/commands/handlers/extra-handlers.js';
import * as localBinaryLaunch from '../../src/tools/local-binary-launch.js';

describe('handleTest shell safety', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('passes test arguments without shell interpolation', async () => {
    (spawnSync as unknown as jest.Mock).mockReturnValue({
      stdout: 'ok',
      stderr: '',
      error: undefined,
    });

    const result = await handleTest(['foo; echo pwned']);

    const testArgs = ['test', '--', 'foo; echo pwned'];
    const onWindows = process.platform === 'win32';
    expect(spawnSync).toHaveBeenCalledWith(
      onWindows ? process.execPath : 'npm',
      onWindows ? [expect.stringMatching(/\.[cm]?js$/i), ...testArgs] : testArgs,
      expect.objectContaining({
        cwd: process.cwd(),
        encoding: 'utf-8',
      })
    );
    expect(result.handled).toBe(true);
    expect(result.entry?.content).toContain('Test results for foo; echo pwned');
  });

  it('utilise le lanceur npm Windows avec le nom de fichier comme argument unique', async () => {
    vi.spyOn(localBinaryLaunch, 'resolveNpmLaunch').mockReturnValueOnce({
      file: 'C:\\Node\\node.exe',
      args: ['C:\\Node\\npm-cli.js', 'test'],
    });
    (spawnSync as unknown as jest.Mock).mockReturnValue({ stdout: 'ok', stderr: '' });

    await handleTest(['nom avec espaces; echo non']);

    expect(spawnSync).toHaveBeenCalledWith(
      'C:\\Node\\node.exe',
      ['C:\\Node\\npm-cli.js', 'test', '--', 'nom avec espaces; echo non'],
      expect.not.objectContaining({ shell: true }),
    );
  });

  it('refuse le repli cmd.exe avec un nom de fichier non sûr', async () => {
    vi.spyOn(localBinaryLaunch, 'resolveNpmLaunch').mockReturnValueOnce({
      file: 'cmd.exe', args: ['/d', '/s', '/c', 'npm test'], windowsVerbatimArguments: true,
    });

    const result = await handleTest(['nom avec espaces; echo non']);

    expect(spawnSync).not.toHaveBeenCalled();
    expect(result.failed).toBe(true);
    expect(result.entry?.content).toContain('Cannot find npm-cli.js');
  });
});
