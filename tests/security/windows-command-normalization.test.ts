import { describe, expect, it, vi } from 'vitest';

import { extractBaseCommand } from '../../src/tools/bash/command-validator.js';

describe('extractBaseCommand Windows normalization', () => {
  it.each([
    ['C:\\Program Files\\PowerShell\\7\\pwsh.exe -NoProfile', 'pwsh'],
    ['"C:\\Program Files\\PowerShell\\7\\PWSH.EXE" -NoProfile', 'pwsh'],
    ['C:\\Windows\\System32\\FORMAT.EXE C:', 'format'],
    ['.\\PWSH.EXE -Command Get-ChildItem', 'pwsh'],
    ['PWSH.EXE -Command Get-ChildItem', 'pwsh'],
  ])('normalizes %s to %s', (command, expected) => {
    expect(extractBaseCommand(command)).toBe(expected);
  });

  it('keeps POSIX normalization unchanged', () => {
    expect(extractBaseCommand('/usr/bin/bash -c "echo ok"')).toBe('bash');
    expect(extractBaseCommand('./git status')).toBe('git');
    expect(extractBaseCommand('NODE_ENV=test /usr/bin/node --version')).toBe('node');
  });
});

it('uses only the operator snapshot to replace common Windows programs', async () => {
  const { captureOperatorOnlyEnv, resetOperatorOnlyEnvSnapshot } = await import('../../src/security/operator-env-snapshot.js');
  resetOperatorOnlyEnvSnapshot();
  captureOperatorOnlyEnv({ CODEBUDDY_WINDOWS_PROGRAMS: 'custom-tool,Git,format.com' });
  vi.stubEnv('CODEBUDDY_WINDOWS_PROGRAMS', 'other');
  vi.resetModules();
  try {
    const { validateCommand } = await import('../../src/tools/bash/command-validator.js');
    expect(validateCommand('custom-tool ok', 'cmd.exe')).toMatchObject({ unknown: true });
    const { isLiteralWindowsProgram } = await import('../../src/security/normalized-command-paths.js');
    expect(isLiteralWindowsProgram('custom-tool', true)).toBe(true);
    expect(validateCommand('git status', 'cmd.exe')).toEqual({ valid: true });
    for (const text of ['node --version', 'custom-tool C:file', 'other ok']) {
      expect(validateCommand(text, 'cmd.exe')).toMatchObject({ valid: false, unknown: true });
    }
    expect(validateCommand('format.com', 'cmd.exe').reason).toMatch(/Blocked command/);
  } finally {
    resetOperatorOnlyEnvSnapshot();
    vi.unstubAllEnvs();
    vi.resetModules();
  }
});
