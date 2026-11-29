/**
 * Chasse aux bogues 2026-11-09 — zone agent-racine.
 *
 * Défaut affirmé : dans la boucle de l'agent, `bash`, `reason`,
 * `generate_document` et `code_exec` passent TOUJOURS par
 * `ToolHandler.executeToolStreaming` (agent-executor.ts, `streamingTools`).
 * Pour `bash`, ce chemin reproduit `executeTool` (hooks + RunStore). Pour
 * `reason` et `generate_document`, il n'appelle que `authorizeToolAction` :
 * ni `before-tool-call` (et son abort), ni `after-tool-call`, ni trace
 * RunStore en cas de succès.
 *
 * Ce test affirme le comportement CORRECT (parité avec `executeTool`).
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const solveStreaming = vi.fn(async function* () {
  yield 'exploring\n';
  return { success: true };
});

// Pas de réseau : le raisonneur réel appellerait un LLM.
vi.mock('../../src/agent/reasoning/index.js', () => ({
  getTreeOfThoughtReasoner: () => ({
    setMode: () => undefined,
    solveStreaming,
    formatResult: () => 'reasoned',
  }),
}));

import { ToolHandler } from '../../src/agent/tool-handler.js';
import { RunStore } from '../../src/observability/run-store.js';
import { getPermissionModeManager, resetPermissionModeManager } from '../../src/security/permission-modes.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { resetToolFilter } from '../../src/utils/tool-filter.js';
import type { ToolResult } from '../../src/types/index.js';
import { removeTestDir } from '../helpers/tmp.js';

async function drain(
  gen: AsyncGenerator<string, ToolResult, undefined>,
): Promise<{ chunks: string[]; result: ToolResult }> {
  const chunks: string[] = [];
  let next = await gen.next();
  while (!next.done) {
    chunks.push(next.value);
    next = await gen.next();
  }
  return { chunks, result: next.value as ToolResult };
}

function call(name: string, args: Record<string, unknown>, id: string) {
  return {
    id,
    type: 'function' as const,
    function: { name, arguments: JSON.stringify(args) },
  };
}

describe('executeToolStreaming : reason et generate_document respectent les hooks et la trace', () => {
  let workDir: string;
  let storeDir: string;
  let store: RunStore;
  const runIds: string[] = [];
  let executeHooks: ReturnType<typeof vi.fn>;
  let abort: boolean;
  let handler: ToolHandler;

  beforeEach(() => {
    resetToolFilter();
    resetPermissionModeManager();
    getPermissionModeManager().setMode('default');
    (ConfirmationService as unknown as { instance?: ConfirmationService }).instance = undefined;
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chasse-stream-doc-'));
    storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chasse-stream-runs-'));
    store = new RunStore(storeDir);
    (RunStore as unknown as { _instance: RunStore | null })._instance = store;
    abort = false;
    executeHooks = vi.fn(async (type: string) =>
      type === 'before-tool-call' && abort ? [{ success: true, duration: 0, abort: true }] : [],
    );
    handler = new ToolHandler({
      checkpointManager: { checkpointBeforeCreate: vi.fn(), checkpointBeforeEdit: vi.fn() } as never,
      hooksManager: { executeHooks } as never,
      marketplace: { executeTool: vi.fn() } as never,
      repairCoordinator: { isRepairEnabled: vi.fn(() => false) } as never,
    });
    handler.restoreWorkingDirectory(workDir);
    // Toute confirmation de politique est accordée : seul le hook peut bloquer.
    handler.setConfirmationCallback(async () => true);
    solveStreaming.mockClear();
  });

  afterEach(async () => {
    ConfirmationService.getInstance().dispose();
    (ConfirmationService as unknown as { instance?: ConfirmationService }).instance = undefined;
    resetPermissionModeManager();
    resetToolFilter();
    for (const runId of runIds.splice(0)) {
      try {
        store.endRun(runId, 'cancelled');
      } catch {
        // déjà terminé
      }
    }
    store.dispose();
    await store.whenStreamsClosed();
    (RunStore as unknown as { _instance: RunStore | null })._instance = null;
    removeTestDir(storeDir);
    removeTestDir(workDir);
  });

  it('generate_document : un hook before-tool-call qui renvoie abort bloque aussi le chemin en flux', async () => {
    abort = true;
    const outputPath = path.join(workDir, 'rapport.docx');
    const args = { type: 'docx', title: 'Rapport', content: '# Partie\n\nTexte.', outputPath };

    // Témoin : executeTool respecte l'abort.
    const direct = await handler.executeTool(call('generate_document', args, 'call-doc-direct'));
    expect(direct.success).toBe(false);
    expect(direct.error).toContain('aborted by a before-tool-call hook');
    expect(fs.existsSync(outputPath)).toBe(false);

    // Chemin réellement emprunté par la boucle de l'agent.
    const { result } = await drain(
      handler.executeToolStreaming(call('generate_document', args, 'call-doc-stream')),
    );
    expect(fs.existsSync(outputPath), 'le fichier ne doit pas être écrit malgré l\'abort du hook').toBe(false);
    expect(result.success).toBe(false);
    expect(result.error).toContain('aborted by a before-tool-call hook');
  });

  it('reason : un hook before-tool-call qui renvoie abort bloque aussi le chemin en flux', async () => {
    abort = true;
    const args = { problem: 'Faut-il ?', mode: 'shallow' };

    const direct = await handler.executeTool(call('reason', args, 'call-reason-direct'));
    expect(direct.success).toBe(false);
    expect(direct.error).toContain('aborted by a before-tool-call hook');

    const { result } = await drain(handler.executeToolStreaming(call('reason', args, 'call-reason-stream')));
    expect(solveStreaming, 'le raisonneur ne doit pas tourner malgré l\'abort du hook').not.toHaveBeenCalled();
    expect(result.success).toBe(false);
    expect(result.error).toContain('aborted by a before-tool-call hook');
  });

  it('generate_document : en succès, les hooks d\'après et la trace RunStore sont émis', async () => {
    const runId = store.startRun('chasse stream generate_document');
    runIds.push(runId);
    handler.setRunId(runId);
    const outputPath = path.join(workDir, 'ok.docx');
    const args = { type: 'docx', title: 'Ok', content: '# Partie\n\nTexte.', outputPath };

    const { result } = await drain(
      handler.executeToolStreaming(call('generate_document', args, 'call-doc-ok')),
    );
    expect(result.success).toBe(true);
    expect(fs.existsSync(outputPath)).toBe(true);

    const hookTypes = executeHooks.mock.calls.map((c) => c[0]);
    expect.soft(hookTypes).toEqual(expect.arrayContaining(['before-tool-call', 'after-tool-call']));

    const events = store.getEvents(runId);
    expect.soft(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'tool_result',
          data: expect.objectContaining({ toolName: 'generate_document', toolCallId: 'call-doc-ok', success: true }),
        }),
      ]),
    );
  });
});
