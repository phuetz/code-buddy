/**
 * Chasse aux bogues du 9/11 — zone outils-registre-bash.
 *
 * docs/security.md:147 promet « Bash Checkpoints — Pre-snapshot of files
 * targeted by destructive commands ». Le test affirme ce comportement CORRECT :
 * avant `rm victim.txt` lancé dans `dir`, un instantané de `dir/victim.txt`
 * est pris, quel que soit le moteur (bac à sable, flux, accès direct après
 * escalade approuvée).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { resetExecPolicy } from '../../src/sandbox/execpolicy.js';
import { clearPermissionsCache } from '../../src/security/declarative-rules.js';
import {
  getPermissionModeManager,
  resetPermissionModeManager,
} from '../../src/security/permission-modes.js';
import { PolicyEngine } from '../../src/security/policy-engine.js';
import { BashTool } from '../../src/tools/bash/bash-tool.js';
import { approveUnknownForms } from '../helpers/unknown-form-approval.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { getCheckpointManager } from '../../src/checkpoints/checkpoint-manager.js';
import * as executionPolicyModule from '../../src/tools/bash/execution-policy.js';
import { evaluateShellExecution } from '../../src/tools/bash/execution-policy.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

const sandboxSuccess = {
  available: true as const,
  result: {
    exitCode: 0,
    stdout: '',
    stderr: '',
    duration: 1,
    timedOut: false,
    backend: 'landlock' as const,
    sandboxed: true,
  },
};

describe('instantané Bash avant rm (docs/security.md:147)', () => {
  let dir: string;
  let victim: string;
  let checkpointSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    delete process.env.CODEBUDDY_NATIVE_SANDBOX;
    delete process.env.CODEBUDDY_SANDBOX_BACKEND;
    resetExecPolicy();
    resetPermissionModeManager();
    clearPermissionsCache();
    PolicyEngine.getInstance().releaseKillSwitch();
    getPermissionModeManager().setMode('default');
    (ConfirmationService as unknown as { instance?: ConfirmationService }).instance = undefined;

    dir = fs.realpathSync(makeTmpDir('cb-chasse-rm-checkpoint-'));
    victim = path.join(dir, 'victim.txt');
    fs.writeFileSync(victim, 'contenu à sauver\n');
    // Le dossier du test n'est jamais le répertoire du processus.
    expect(path.resolve(dir)).not.toBe(path.resolve(process.cwd()));

    checkpointSpy = vi
      .spyOn(getCheckpointManager(), 'checkpointBeforeEdit')
      .mockImplementation(() => ({}) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    (ConfirmationService as unknown as { instance?: ConfirmationService }).instance = undefined;
    resetExecPolicy();
    resetPermissionModeManager();
    clearPermissionsCache();
    removeTestDir(dir);
  });

  function checkpointedPaths(): string[] {
    return checkpointSpy.mock.calls.map((call) => path.normalize(String(call[0])));
  }

  it('la politique envoie `rm victim.txt` au bac à sable (chemin par défaut)', async () => {
    await expect(evaluateShellExecution('rm victim.txt', dir)).resolves.toMatchObject(
      process.platform === 'win32' ? { action: 'ask', reviewOnly: true } : { action: 'sandbox' },
    );
  });

  it('chemin bac à sable (execute) : instantané de dir/victim.txt avant exécution', async () => {
    const review = process.platform === 'win32' ? approveUnknownForms() : undefined;
    const sandboxSpy = vi
      .spyOn(executionPolicyModule, 'executeInWorkspaceSandbox')
      .mockResolvedValue(sandboxSuccess as never);
    const tool = new BashTool();
    const result = await tool.execute('rm victim.txt', 10000, dir);
    tool.dispose();

    if (review) expect(review).toHaveBeenCalledWith(
      expect.objectContaining({ localTerminalOnly: true, forcePrompt: true, filename: 'rm victim.txt' }), 'bash',
    );
    expect(sandboxSpy).toHaveBeenCalled();
    expect(result.success).toBe(true);
    expect(checkpointedPaths()).toEqual([path.normalize(victim)]);
  });

  it('chemin en flux (executeStreaming) : instantané de dir/victim.txt avant exécution', async () => {
    const review = process.platform === 'win32' ? approveUnknownForms() : undefined;
    const sandboxSpy = vi
      .spyOn(executionPolicyModule, 'executeInWorkspaceSandbox')
      .mockResolvedValue(sandboxSuccess as never);
    const tool = new BashTool();
    const gen = tool.executeStreaming('rm victim.txt', 10000, dir);
    let step = await gen.next();
    while (!step.done) step = await gen.next();
    tool.dispose();

    if (review) expect(review).toHaveBeenCalledWith(
      expect.objectContaining({ localTerminalOnly: true, forcePrompt: true, filename: 'rm victim.txt' }), 'bash',
    );
    expect(sandboxSpy).toHaveBeenCalled();
    expect(step.value.success).toBe(true);
    expect(checkpointedPaths()).toEqual([path.normalize(victim)]);
  });

  it('accès direct après escalade approuvée : l’instantané vise dir/victim.txt, pas process.cwd()', async () => {
    vi.spyOn(executionPolicyModule, 'executeInWorkspaceSandbox').mockResolvedValue({
      available: false,
      unavailableBackend: true,
      reason: 'Workspace sandbox unavailable',
    } as never);
    vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({
      confirmed: true,
    } as never);
    const tool = new BashTool();
    // Aucun processus réel : seul le moment de l'instantané nous intéresse.
    const spawnSpy = vi
      .spyOn(tool as unknown as { executeWithSpawn: () => Promise<unknown> }, 'executeWithSpawn')
      .mockResolvedValue({ stdout: '', stderr: '', exitCode: 0 });
    const result = await tool.execute('rm victim.txt', 10000, dir);
    tool.dispose();

    expect(spawnSpy).toHaveBeenCalled();
    expect(result.success).toBe(true);
    expect(checkpointedPaths()).not.toContain(path.normalize(path.join(process.cwd(), 'victim.txt')));
    expect(checkpointedPaths()).toEqual([path.normalize(victim)]);
  });
});
