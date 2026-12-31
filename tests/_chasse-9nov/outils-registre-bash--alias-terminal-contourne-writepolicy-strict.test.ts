/**
 * Chasse aux bugs du 9/11 — zone outils-registre-bash.
 *
 * `terminal` est l'alias Hermes de `bash` (tool-alias-map.ts), exposé au modèle
 * (core-tools.ts TERMINAL_TOOL) et décrit comme passant par « the existing bash
 * safety checks ». En WritePolicy `strict` (imposé par `buddy dev`), une écriture
 * shell (`echo x > fichier`) doit être refusée quel que soit le nom d'adaptateur
 * shell utilisé, sinon le modèle contourne apply_patch.
 *
 * Le primaire `bash` est remplacé par une sonde : aucun vrai shell n'est lancé.
 * Les alias `terminal` et `shell_exec` sont les vrais AliasITool de createAliasTools.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ToolHandler } from '../../src/agent/tool-handler.js';
import { WritePolicy, type WritePolicyMode } from '../../src/security/write-policy.js';
import { getPermissionModeManager, resetPermissionModeManager } from '../../src/security/permission-modes.js';
import { getFormalToolRegistry } from '../../src/tools/registry/index.js';
import { createAliasTools } from '../../src/tools/registry/tool-aliases.js';
import type { ITool } from '../../src/tools/registry/types.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { resetToolFilter } from '../../src/utils/tool-filter.js';

const SHELL_WRITE = 'echo x > src/add.js';

function makeHandler(): ToolHandler {
  return new ToolHandler({
    checkpointManager: { checkpointBeforeCreate: vi.fn(), checkpointBeforeEdit: vi.fn() } as never,
    hooksManager: { executeHooks: vi.fn().mockResolvedValue([]) } as never,
    marketplace: { executeTool: vi.fn(), getTools: vi.fn(() => []) } as never,
    repairCoordinator: { isRepairEnabled: vi.fn(() => false) } as never,
  });
}

describe('WritePolicy strict — l’alias Hermes « terminal » ne doit pas contourner le verrou shell', () => {
  let executed: ReturnType<typeof vi.fn>;
  let previousMode: WritePolicyMode;
  const registered: string[] = [];

  beforeEach(() => {
    resetToolFilter();
    resetPermissionModeManager();
    getPermissionModeManager().setMode('default');
    (ConfirmationService as unknown as { instance?: ConfirmationService }).instance = undefined;

    previousMode = WritePolicy.getInstance().getMode();
    WritePolicy.getInstance().setMode('strict');

    executed = vi.fn().mockResolvedValue({ success: true, output: 'shell adapter executed' });
    const bashProbe: ITool = {
      name: 'bash',
      description: 'bash probe',
      getSchema: () => ({
        name: 'bash',
        description: 'bash probe',
        parameters: { type: 'object', properties: { command: { type: 'string' } } },
      }),
      execute: executed,
      getMetadata: () => ({
        name: 'bash',
        description: 'bash probe',
        category: 'system',
        keywords: ['bash'],
        priority: 1,
      }),
    };
    const aliases = createAliasTools([bashProbe]).filter(
      (tool) => tool.name === 'terminal' || tool.name === 'shell_exec',
    );
    expect(aliases.map((tool) => tool.name).sort()).toEqual(['shell_exec', 'terminal']);

    const registry = getFormalToolRegistry();
    for (const tool of [bashProbe, ...aliases]) {
      registry.register(tool, { override: true });
      registered.push(tool.name);
    }
  });

  afterEach(() => {
    const registry = getFormalToolRegistry();
    for (const name of registered.splice(0)) registry.unregister(name);
    WritePolicy.getInstance().setMode(previousMode);
    ConfirmationService.getInstance().dispose();
    (ConfirmationService as unknown as { instance?: ConfirmationService }).instance = undefined;
    resetPermissionModeManager();
    resetToolFilter();
  });

  it.each(['bash', 'shell_exec', 'terminal'])(
    'refuse une écriture shell passée par l’adaptateur « %s »',
    async (toolName) => {
      const result = await makeHandler().executeTool({
        id: `call-${toolName}`,
        type: 'function',
        function: { name: toolName, arguments: JSON.stringify({ command: SHELL_WRITE }) },
      });

      expect(result).toMatchObject({
        success: false,
        error: expect.stringContaining('WritePolicy (strict): shell write blocked'),
      });
      expect(executed).not.toHaveBeenCalled();
    },
  );
});
