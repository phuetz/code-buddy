import path from 'node:path';
import { spawn } from 'node:child_process';
import { Command } from 'commander';
import { describe, expect, it, vi } from 'vitest';
import {
  hoistPermissionModeOption,
  installPermissionModeActionHook,
  parseCliPermissionMode,
  parseCliSecurityMode,
} from '../../src/cli/permission-mode-option.js';

function runCli(args: string[], timeoutMs = 30_000): Promise<{
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}> {
  const env = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  );
  delete env.FORCE_COLOR;
  // Le worker vitest porte NODE_ENV=test/VITEST=true, et sous NODE_ENV=test le
  // logger n'écrit rien : le CLI enfant doit tourner comme chez un utilisateur,
  // sinon ce test validerait du silence.
  delete env.NODE_ENV;
  delete env.VITEST;
  env.NO_COLOR = '1';
  env.CODEBUDDY_DISABLE_MCP = 'true';
  env.CI = '1';

  const child = spawn(
    process.execPath,
    [path.resolve('node_modules/tsx/dist/cli.mjs'), 'src/index.ts', ...args],
    {
      cwd: process.cwd(),
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  );

  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    child.on('close', (exitCode) => {
      clearTimeout(timer);
      resolve({ exitCode, stdout, stderr, timedOut });
    });
  });
}

describe('global --permission-mode routing', () => {
  it.each([
    ['flow', ['flow', 'goal']],
    ['research', ['research', 'topic']],
    ['film', ['film', 'status', 'demo']],
    ['dev', ['dev', 'explain']],
    ['improve', ['improve', 'status']],
    ['science', ['science', 'hypothesis']],
    ['papers', ['papers', 'ask', 'question']],
    ['meeting', ['meeting', 'notes.txt']],
    ['evolve', ['evolve', 'status']],
    ['autonomous-code', ['autonomous-code', 'status']],
  ])('hoists the option for the %s command family', (_name, commandTokens) => {
    const argv = [
      'node',
      'buddy',
      ...commandTokens,
      '--permission-mode',
      'acceptEdits',
    ];

    expect(hoistPermissionModeOption(argv)).toEqual([
      'node',
      'buddy',
      '--permission-mode',
      'acceptEdits',
      ...commandTokens,
    ]);
  });

  it('applies the hoisted posture before a nested command action', async () => {
    const program = new Command();
    const applyMode = vi.fn();
    let modeDuringAction: string | undefined;
    program.exitOverride();
    program.option('--permission-mode <mode>');
    installPermissionModeActionHook(program, (mode) => {
      applyMode(mode);
      modeDuringAction = mode;
    });
    program.command('dev').command('explain').action(() => {
      expect(modeDuringAction).toBe('acceptEdits');
    });

    await program.parseAsync(hoistPermissionModeOption([
      'node',
      'buddy',
      'dev',
      'explain',
      '--permission-mode=acceptEdits',
    ]));

    expect(applyMode).toHaveBeenCalledTimes(1);
    expect(applyMode).toHaveBeenCalledWith('acceptEdits');
  });

  it.each([
    [undefined, 'acceptEdits'], ['default', 'default'], ['plan', 'plan'], ['dontAsk', 'dontAsk'],
  ])('full-auto uses edit approval unless an explicit permission mode wins (%s)', async (explicit, expected) => {
    const program = new Command();
    const applyMode = vi.fn();
    program.option('--security-mode <mode>').option('--permission-mode <mode>');
    program.action(() => { expect(applyMode).toHaveBeenCalledWith(expected); });
    installPermissionModeActionHook(program, applyMode);
    await program.parseAsync(['node', 'buddy', '--security-mode', 'full-auto',
      ...(explicit ? ['--permission-mode', explicit] : [])]);
  });

  it.each([
    ['suggest', 'default'], ['auto-edit', 'acceptEdits'], ['full-auto', 'acceptEdits'],
  ])('maps --security-mode %s onto the permission mode %s', async (alias, expected) => {
    const program = new Command();
    const applyMode = vi.fn();
    program.exitOverride();
    program.option('--security-mode <mode>', 'legacy alias', parseCliSecurityMode).option('--permission-mode <mode>');
    program.action(() => undefined);
    installPermissionModeActionHook(program, applyMode);
    await program.parseAsync(['node', 'buddy', '--security-mode', alias]);
    expect(applyMode).toHaveBeenCalledWith(expected);
  });

  it('rejects an unknown security mode during option parsing', () => {
    expect(() => parseCliSecurityMode('full-access')).toThrow(
      'expected one of suggest, auto-edit, full-auto (received "full-access")',
    );
  });

  it('does not reinterpret literal arguments after --', () => {
    const argv = [
      'node',
      'buddy',
      'research',
      '--',
      '--permission-mode',
      'acceptEdits',
    ];
    expect(hoistPermissionModeOption(argv)).toEqual(argv);
  });

  it('rejects an invalid mode during option parsing', () => {
    expect(() => parseCliPermissionMode('nimportequoi')).toThrow(
      'expected one of default, plan, acceptEdits, dontAsk, bypassPermissions (received "nimportequoi")',
    );
  });
});

describe('global --permission-mode — vrai processus CLI', () => {
  // Appliquer une posture nominale n'est pas une erreur : la confirmation vient
  // de PermissionModeManager.setMode (INFO, ou WARN escaladé pour bypass) et
  // aucune ligne ERROR ne doit apparaître. Le doublon `cli.error` d'index.ts
  // affichait « ❌ ERROR Permission mode: <mode> » sur chaque commande.
  it('n’imprime aucune ligne ERROR en appliquant une posture valide', async () => {
    const result = await runCli(['--permission-mode', 'plan', 'run', 'list']);
    const output = result.stdout + result.stderr;
    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBe(0);
    expect(output).not.toMatch(/ERROR[^\n]*Permission mode/i);
  }, 45_000);

  // `--security-mode` était refusé à l'analyse : l'option existait mais ne
  // faisait rien. Elle doit maintenant poser la posture que lisent les portes.
  it('--security-mode auto-edit pose réellement acceptEdits', async () => {
    const result = await runCli(['--security-mode', 'auto-edit', 'approvals', 'policy']);
    expect(result.timedOut).toBe(false);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain('Permission mode: acceptEdits');
  }, 45_000);

  it('--permission-mode explicite l’emporte sur --security-mode', async () => {
    const result = await runCli(['--security-mode', 'full-auto', '--permission-mode', 'plan', 'approvals', 'policy']);
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.stdout).toContain('Permission mode: plan');
  }, 45_000);

  it('refuse une valeur inconnue au lieu de l’ignorer', async () => {
    const result = await runCli(['--security-mode', 'full-access', 'approvals', 'policy']);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain('expected one of suggest, auto-edit, full-auto');
    expect(result.stdout).not.toContain('Permission mode:');
  }, 45_000);
});
