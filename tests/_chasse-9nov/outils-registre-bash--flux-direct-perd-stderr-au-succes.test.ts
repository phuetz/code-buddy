/**
 * Chasse aux bogues du 9/11 — zone outils-registre-bash.
 *
 * Affirmation : sur le chemin direct en flux (bac à sable indisponible,
 * escalade approuvée), une commande RÉUSSIE rend au modèle stdout seul
 * (`stdout.text()`, streaming-executor.ts:295), alors que le chemin bufferisé
 * (`captureShellOutput`, bash-tool.ts:612) et la branche bac à sable du flux
 * (streaming-executor.ts:122) joignent « STDERR: … ».
 *
 * Ce test affirme le comportement CORRECT : le résultat final du flux contient
 * stderr comme le résultat bufferisé.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as executionPolicy from '../../src/tools/bash/execution-policy.js';
import { BashTool } from '../../src/tools/bash/index.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import {
  approveSandboxUnavailableEscalations,
  clearSandboxEscalationBridge,
} from '../helpers/sandbox-escalation-bridge.js';

async function streamFinal(bash: BashTool, command: string) {
  const gen = bash.executeStreaming(command, 10000);
  let next = await gen.next();
  while (!next.done) next = await gen.next();
  return next.value;
}

describe.skipIf(process.platform === 'win32')('flux direct : stderr au succès', () => {
  let bash: BashTool;

  beforeEach(() => {
    delete process.env.CODEBUDDY_NATIVE_SANDBOX;
    bash = new BashTool();
    const service = ConfirmationService.getInstance();
    service.setSessionFlag('bashCommands', true);
    approveSandboxUnavailableEscalations(service);
    // Force le chemin direct (spawn) dans les deux modes, sur tout hôte.
    vi.spyOn(executionPolicy, 'executeInWorkspaceSandbox').mockResolvedValue({
      available: false,
      reason: 'Workspace sandbox unavailable (chasse 9/11)',
      // Fusion contestés-suite : la base n'accorde l'escalade « unavailable » qu'à ce marqueur (78515e33768).
      unavailableBackend: true,
    });
  });

  afterEach(() => {
    delete process.env.CODEBUDDY_NATIVE_SANDBOX;
    bash.dispose();
    vi.restoreAllMocks();
    const service = ConfirmationService.getInstance();
    clearSandboxEscalationBridge(service);
    service.setSessionFlag('bashCommands', false);
  });

  it('rend stderr au modèle comme le chemin bufferisé', async () => {
    const command = 'echo out; echo warn-on-stderr >&2';

    const buffered = await bash.execute(command, 10000);
    expect(buffered.success).toBe(true);
    // Témoin : le chemin bufferisé joint bien stderr.
    expect(buffered.output).toContain('STDERR: warn-on-stderr');

    const streamed = await streamFinal(bash, command);
    expect(streamed.success).toBe(true);
    expect(streamed.output).toContain('warn-on-stderr');
  });

  it("ne rend pas une sortie vide quand la commande n'écrit que sur stderr", async () => {
    const streamed = await streamFinal(bash, 'echo only-on-stderr >&2');
    expect(streamed.success).toBe(true);
    expect(streamed.output).toContain('only-on-stderr');
  });
});
