/**
 * flag_inconsistent_test doit passer par ToolHandler, pas seulement par
 * execute() direct. En default et en acceptEdits, avec ou sans TTY, buddy loop
 * ne doit ni refuser ni attendre une confirmation Ink qui n'existe pas.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ToolHandler } from '../../src/agent/tool-handler.js';
import {
  inconsistentTestJournalPath,
  resetInconsistentTestFlags,
} from '../../src/agent/dev-loop/inconsistent-tests.js';
import {
  getPermissionModeManager,
  resetPermissionModeManager,
} from '../../src/security/permission-modes.js';
import { getPolicyManager } from '../../src/security/tool-policy/index.js';
import { getFormalToolRegistry } from '../../src/tools/registry/index.js';
import type { ITool } from '../../src/tools/registry/types.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { resetToolFilter } from '../../src/utils/tool-filter.js';

const TOOL = 'flag_inconsistent_test';
const PROBE = 'flag_policy_probe_modifies';

function makeHandler(): ToolHandler {
  return new ToolHandler({
    checkpointManager: {
      checkpointBeforeCreate: vi.fn(),
      checkpointBeforeEdit: vi.fn(),
    } as never,
    hooksManager: {
      executeHooks: vi.fn().mockResolvedValue([]),
    } as never,
    marketplace: {
      executeTool: vi.fn(),
    } as never,
    repairCoordinator: {
      isRepairEnabled: vi.fn(() => false),
    } as never,
  });
}

function call() {
  return {
    id: 'call-flag',
    type: 'function' as const,
    function: {
      name: TOOL,
      arguments: JSON.stringify({
        file: 'tests/foo.test.ts',
        test: 'adds two',
        reason: 'le test affirme 4 et 5',
      }),
    },
  };
}

async function withTty<T>(isTTY: boolean, fn: () => Promise<T>): Promise<T> {
  const stdin = process.stdin as NodeJS.ReadStream & { isTTY?: boolean };
  const previous = Object.getOwnPropertyDescriptor(stdin, 'isTTY');
  Object.defineProperty(stdin, 'isTTY', { value: isTTY, configurable: true });
  try {
    return await fn();
  } finally {
    if (previous) Object.defineProperty(stdin, 'isTTY', previous);
    else delete (stdin as { isTTY?: boolean }).isTTY;
  }
}

function executeOrDeadlock(handler: ToolHandler) {
  return Promise.race([
    handler.executeTool(call()),
    new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error('DEADLOCK_WAITING_FOR_UI_CONFIRMATION')), 1500);
    }),
  ]);
}

describe('flag_inconsistent_test through ToolHandler', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-flag-policy-'));
    resetToolFilter();
    resetPermissionModeManager();
    resetInconsistentTestFlags();
    (ConfirmationService as unknown as { instance?: ConfirmationService }).instance = undefined;
    ConfirmationService.getInstance().setSessionFlag('allOperations', true);
    getPolicyManager().clearSessionOverride(TOOL);
  });

  afterEach(() => {
    getFormalToolRegistry().unregister(PROBE);
    getPolicyManager().clearSessionOverride(TOOL);
    ConfirmationService.getInstance().dispose();
    (ConfirmationService as unknown as { instance?: ConfirmationService }).instance = undefined;
    resetPermissionModeManager();
    resetToolFilter();
    resetInconsistentTestFlags();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  for (const mode of ['default', 'acceptEdits'] as const) {
    for (const isTTY of [false, true]) {
      it(`journals in ${mode} when stdin TTY is ${String(isTTY)}`, async () => {
        getPermissionModeManager().setMode(mode);
        const handler = makeHandler();
        handler.setWorkingDirectory(dir);
        const result = await withTty(isTTY, () => executeOrDeadlock(handler));
        expect(result.success).toBe(true);
        expect(result.error).toBeUndefined();
        const journal = fs.readFileSync(inconsistentTestJournalPath(dir), 'utf8');
        expect(journal).toContain('adds two');
        expect(journal).toContain('le test affirme 4 et 5');
      });
    }
  }

  it('still honours an explicit deny', async () => {
    getPolicyManager().setSessionOverride(TOOL, 'deny');
    getPermissionModeManager().setMode('acceptEdits');
    const handler = makeHandler();
    handler.setWorkingDirectory(dir);
    const result = await withTty(false, () => executeOrDeadlock(handler));
    expect(result.success).toBe(false);
    expect(result.error).toContain('not allowed');
    expect(fs.existsSync(inconsistentTestJournalPath(dir))).toBe(false);
  });

  it('still asks when a session override says confirm, and fails closed without a TTY', async () => {
    getPolicyManager().setSessionOverride(TOOL, 'confirm');
    getPermissionModeManager().setMode('default');
    const handler = makeHandler();
    handler.setWorkingDirectory(dir);
    expect(handler.getToolPolicy(TOOL, { file: 'tests/foo.test.ts' }).action).toBe('confirm');
    const result = await withTty(false, () => executeOrDeadlock(handler));
    expect(result.success).toBe(false);
    expect(result.error).toContain('Approval requires an interactive terminal');
    expect(fs.existsSync(inconsistentTestJournalPath(dir))).toBe(false);
  });

  it('does not auto-allow every tool that modifies files', () => {
    const probe: ITool = {
      name: PROBE,
      description: 'probe',
      getSchema: () => ({
        name: PROBE,
        description: 'probe',
        parameters: { type: 'object', properties: {} },
      }),
      execute: vi.fn(),
      getMetadata: () => ({
        name: PROBE,
        description: 'probe',
        category: 'utility',
        keywords: ['probe'],
        priority: 1,
        modifiesFiles: true,
        requiresConfirmation: false,
        fleetSafe: false,
      }),
    };
    getFormalToolRegistry().register(probe, { override: true });
    const handler = makeHandler();
    expect(handler.getToolPolicy(PROBE, {}).action).toBe('confirm');
    expect(
      handler.getToolPolicy(TOOL, {
        file: 'tests/foo.test.ts',
        test: 'adds two',
        reason: 'contradiction',
      }).action
    ).toBe('allow');
  });
});
