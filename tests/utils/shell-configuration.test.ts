import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const resolution = vi.hoisted(() => ({
  resolveExecutable: vi.fn<(executable: string) => string | undefined>(),
}));

vi.mock('../../src/utils/command-exists.js', () => ({
  resolveExecutable: resolution.resolveExecutable,
}));

const originalComSpec = process.env.ComSpec;

async function loadShellConfiguration() {
  return import('../../src/utils/shell-configuration.js');
}

beforeEach(() => {
  vi.resetModules();
  resolution.resolveExecutable.mockReset();
  delete process.env.ComSpec;
});

afterAll(() => {
  if (originalComSpec === undefined) {
    delete process.env.ComSpec;
  } else {
    process.env.ComSpec = originalComSpec;
  }
});

describe('getShellConfiguration', () => {
  it('selects Bash for an injected Unix platform without probing executables', async () => {
    const { getShellConfiguration } = await loadShellConfiguration();

    expect(getShellConfiguration('linux')).toEqual({
      executable: 'bash',
      argsPrefix: ['-c'],
      shell: 'bash',
    });
    expect(resolution.resolveExecutable).not.toHaveBeenCalled();
  });

  it('keeps ComSpec when it points to PowerShell', async () => {
    process.env.ComSpec = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
    const { getShellConfiguration } = await loadShellConfiguration();

    expect(getShellConfiguration('win32')).toEqual({
      executable: process.env.ComSpec,
      argsPrefix: ['-NoProfile', '-NonInteractive', '-Command'],
      shell: 'powershell',
    });
    expect(resolution.resolveExecutable).not.toHaveBeenCalled();
  });

  it('prefers a resolved PowerShell 7 when ComSpec is not PowerShell', async () => {
    process.env.ComSpec = 'C:\\Windows\\System32\\cmd.exe';
    resolution.resolveExecutable.mockReturnValue('C:\\Program Files\\PowerShell\\7\\pwsh.exe');
    const { getShellConfiguration } = await loadShellConfiguration();

    expect(getShellConfiguration('win32')).toEqual({
      executable: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
      argsPrefix: ['-NoProfile', '-NonInteractive', '-Command'],
      shell: 'powershell',
    });
    expect(resolution.resolveExecutable).toHaveBeenCalledWith('pwsh.exe', {
      platform: 'win32',
    });
  });

  it('falls back to Windows PowerShell 5.1 when PowerShell 7 is absent', async () => {
    resolution.resolveExecutable.mockReturnValueOnce(undefined).mockReturnValueOnce('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
    const { getShellConfiguration } = await loadShellConfiguration();

    expect(getShellConfiguration('win32')).toEqual({
      executable: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
      argsPrefix: ['-NoProfile', '-NonInteractive', '-Command'],
      shell: 'powershell',
    });
  });

  it('requires an absolute Windows shell selected by the operator or the search path', async () => {
    process.env.ComSpec = 'pwsh.exe';
    const { getShellConfiguration } = await loadShellConfiguration();
    expect(() => getShellConfiguration('win32')).toThrow(/PowerShell/);
  });

  it('caches executable resolution per platform', async () => {
    resolution.resolveExecutable.mockReturnValue('C:\\Tools\\pwsh.exe');
    const { getShellConfiguration } = await loadShellConfiguration();

    expect(getShellConfiguration('win32')).toEqual(getShellConfiguration('win32'));
    expect(resolution.resolveExecutable).toHaveBeenCalledTimes(1);
  });
});

describe('portable working-directory command', () => {
  it('prints a plain path under PowerShell without formatting headers', async () => {
    const { shellWorkingDirectoryCommand } = await loadShellConfiguration();
    expect(shellWorkingDirectoryCommand(' pwd ', { executable: 'pwsh.exe', argsPrefix: ['-Command'], shell: 'powershell' }))
      .toBe('Get-Location | Select-Object -ExpandProperty Path');
    expect(shellWorkingDirectoryCommand('pwd', { executable: 'bash', argsPrefix: ['-c'], shell: 'bash' })).toBe('pwd');
    expect(shellWorkingDirectoryCommand('pwd; echo ok', { executable: 'pwsh.exe', argsPrefix: ['-Command'], shell: 'powershell' })).toBe('pwd; echo ok');
  });
});

describe('portable directory listing command', () => {
  const bash = { executable: 'bash', argsPrefix: ['-c'], shell: 'bash' } as const;
  const powershell = {
    executable: 'pwsh.exe',
    argsPrefix: ['-NoProfile', '-NonInteractive', '-Command'],
    shell: 'powershell',
  } as const;

  it('keeps the POSIX listing byte-identical and emits Get-ChildItem on PowerShell', async () => {
    const { shellListFilesCommand } = await loadShellConfiguration();

    expect(shellListFilesCommand('.', bash)).toBe("ls -la '.'");
    // `ls -la` reaches Get-ChildItem on Windows, which binds `-la` to no
    // parameter and exits non-zero: the listing must be spelled for that shell.
    expect(shellListFilesCommand('.', powershell)).toBe("Get-ChildItem -Force -LiteralPath '.'");
    expect(shellListFilesCommand('C:\\Users\\test dir', powershell)).toBe(
      "Get-ChildItem -Force -LiteralPath 'C:\\Users\\test dir'",
    );
  });

  it('quotes an embedded single quote the way each shell expects', async () => {
    const { quoteShellArgument } = await loadShellConfiguration();

    expect(quoteShellArgument("it's", bash)).toBe("'it'\\''s'");
    expect(quoteShellArgument("it's", powershell)).toBe("'it''s'");
  });
});
