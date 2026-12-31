/**
 * Le second chemin de la « famille cwd embarqué ». `bash-tool.ts` a été corrigé
 * (`isBareChangeDirectory`) pour ne traiter comme changement de répertoire qu'un
 * `cd` SEUL, mais `tool-handler.ts` (le chemin headless/streaming) gardait le
 * `command.startsWith('cd ')` naïf : `cd /repo && node --test && git status` était
 * stat comme un répertoire entier → « Cannot change directory … &&  … », et l'agent
 * headless ne lançait plus ses tests. Mesuré en conditions réelles le 27/08/2026.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ToolHandler } from '../../src/agent/tool-handler.js';
import type { ToolResult } from '../../src/types/index.js';

type WithPrivate = {
  changeSessionDirectory(command: string, baseCwd: string): Promise<ToolResult | null>;
  getWorkingDirectory(): string;
};

describe('ToolHandler — `cd` composé ne doit pas être traité comme un changement de répertoire', () => {
  let handler: ToolHandler;
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'th-cd-compound-'));
    vi.stubEnv('HOME', dir);
    vi.stubEnv('USERPROFILE', dir);
    handler = new ToolHandler({
      checkpointManager: { checkpointBeforeCreate: vi.fn(), checkpointBeforeEdit: vi.fn() } as never,
      hooksManager: { executeHooks: vi.fn().mockResolvedValue([]) } as never,
      marketplace: { executeTool: vi.fn() } as never,
      repairCoordinator: { isRepairEnabled: vi.fn(() => false) } as never,
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('laisse passer `cd <dir> && cmd` au shell (retourne null), sans stat la chaîne entière', async () => {
    const result = await (handler as unknown as WithPrivate).changeSessionDirectory(
      `cd ${dir} && node --test && git status --short`,
      dir,
    );
    // null = non intercepté → exécution shell normale, où `cd X && Y` a son sens.
    expect(result).toBeNull();
  });

  it('laisse la commande composée au shell quand le dossier appartient à l’appelant', async () => {
    const isolation = await import('../../src/workspace/workspace-isolation.js');
    const scope = vi.spyOn(isolation, 'scopedSessionDirectory').mockReturnValue(dir);
    try {
      const session = handler as unknown as WithPrivate;
      expect(await session.changeSessionDirectory('cd app && pwd', dir)).toBeNull();
      expect(await session.changeSessionDirectory('cd app', dir)).toMatchObject({ success: false });
    } finally { scope.mockRestore(); }
  });

  it('ne se laisse pas berner par un `cd` suivi d’un `;` ou d’un `|`', async () => {
    expect(
      await (handler as unknown as WithPrivate).changeSessionDirectory(`cd ${dir}; ls`, dir),
    ).toBeNull();
    expect(
      await (handler as unknown as WithPrivate).changeSessionDirectory(`cd ${dir} | cat`, dir),
    ).toBeNull();
  });

  it('change toujours le répertoire pour un `cd <dir>` SEUL (pas de régression)', async () => {
    const result = await (handler as unknown as WithPrivate).changeSessionDirectory(`cd ${dir}`, dir);
    expect(result?.success).toBe(true);
    expect(fs.realpathSync((handler as unknown as WithPrivate).getWorkingDirectory())).toBe(
      fs.realpathSync(dir),
    );
  });

  it('garde la session en place avant une validation négative', async () => {
    const session = handler as unknown as WithPrivate;
    const before = session.getWorkingDirectory();
    fs.mkdirSync(path.join(dir, '.ssh'));
    for (const line of ['cd ~/.ssh', 'cd ~someone']) {
      expect(await session.changeSessionDirectory(line, dir)).toBeNull();
      expect(session.getWorkingDirectory()).toBe(before);
    }
  });

  it('emploie le dossier annoncé après une continuation', async () => {
    const session = handler as unknown as WithPrivate;
    const target = path.join(dir, 'mon projet');
    fs.mkdirSync(target);
    if (process.platform === 'win32') {
      const before = session.getWorkingDirectory();
      expect(await session.changeSessionDirectory('cd mon\\ pro\\\njet', dir)).toBeNull();
      expect(session.getWorkingDirectory()).toBe(before);
      expect(await session.changeSessionDirectory('cd "mon projet"', dir)).toMatchObject({ success: true });
    } else expect(await session.changeSessionDirectory('cd mon\\ pro\\\njet', dir)).toMatchObject({ success: true });
    expect(session.getWorkingDirectory()).toBe(fs.realpathSync(target));
  });

  it('résout le dossier personnel de la session', async () => {
    const home = dir;
    const target = path.join(home, 'projet');
    fs.mkdirSync(target, { recursive: true });
    const session = handler as unknown as WithPrivate;
    expect(await session.changeSessionDirectory('cd ~/projet', home)).toMatchObject({ success: true });
    expect(session.getWorkingDirectory()).toBe(fs.realpathSync(target));
  });

  it('rejette proprement un `cd <dir>` SEUL vers un répertoire inexistant', async () => {
    const result = await (handler as unknown as WithPrivate).changeSessionDirectory(
      `cd ${path.join(dir, 'nexistepas')}`,
      dir,
    );
    expect(result?.success).toBe(false);
    expect(result?.error).toMatch(/Cannot change directory/);
  });
});

it('passes the normalized session command to the write policy', async () => {
  const { WritePolicy } = await import('../../src/security/write-policy.js');
  const { getShellConfiguration } = await import('../../src/utils/shell-configuration.js');
  const handler = new ToolHandler({
    checkpointManager: {} as never, hooksManager: { executeHooks: vi.fn() } as never,
    marketplace: {} as never, repairCoordinator: {} as never,
  });
  const { getPermissionModeManager } = await import('../../src/security/permission-modes.js');
  const decision = vi.spyOn(getPermissionModeManager(), 'checkPermission');
  const gate = vi.spyOn(WritePolicy.getInstance(), 'gateShell').mockResolvedValue({ allowed: false, reason: 'fixture' });
  try {
    const command = getShellConfiguration().shell === 'powershell' ? 'pwd' : 'echo hel\\\nlo';
    const action = handler as unknown as { authorizeToolAction(name: string, args: object, context: object, hooks: object): Promise<unknown> };
    await action.authorizeToolAction('bash', { command }, {}, {});
    expect(gate).toHaveBeenCalledWith(command === 'pwd' ? 'Get-Location | Select-Object -ExpandProperty Path' : 'echo hello');
    expect(decision.mock.calls[0]?.[0]).toBe(gate.mock.calls[0]?.[0]);
  } finally { decision.mockRestore(); gate.mockRestore(); }
});
