/**
 * Chasse aux bugs 2026-11-09 — outils-registre-bash
 *
 * `ToolHooksManager.executeWithTimeout()` met un hook asynchrone en course avec
 * un `setTimeout(hookTimeoutMs)` qui n'est jamais annulé. Une fois le hook
 * résolu, le minuteur reste armé, retient la boucle d'événements, puis émet
 * `hook:timeout` pour un hook qui a pourtant réussi.
 *
 * Ce test affirme le comportement CORRECT : il doit échouer sur le code actuel.
 * Horloge factice : aucun délai réel, aucun réseau.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ToolHooksManager,
  type ToolHookContext,
  type ToolHookResult,
} from '../../src/tools/hooks/tool-hooks.js';

const HOOK_TIMEOUT_MS = 30;

function makeContext(): ToolHookContext {
  return {
    toolName: 'test_tool',
    originalArgs: { foo: 'bar' },
    args: { foo: 'bar' },
    toolCallId: 'call_chasse',
    timestamp: 0,
  };
}

describe('ToolHooksManager — minuteur de dépassement des hooks asynchrones', () => {
  let manager: ToolHooksManager;

  beforeEach(() => {
    vi.useFakeTimers();
    manager = new ToolHooksManager({ hookTimeoutMs: HOOK_TIMEOUT_MS });
  });

  afterEach(() => {
    manager.clearAll();
    manager.removeAllListeners();
    vi.useRealTimers();
  });

  it('un hook before asynchrone qui réussit ne laisse aucun minuteur armé', async () => {
    manager.registerBeforeHook('fast-before', async () => undefined);
    const baseline = vi.getTimerCount();

    await manager.executeBeforeHooks(makeContext());

    expect(vi.getTimerCount(), 'minuteurs encore armés après la fin du hook').toBe(baseline);
  });

  it('un hook before asynchrone qui réussit n’émet jamais hook:timeout', async () => {
    const timeouts: string[] = [];
    manager.on('hook:timeout', (_stage, hookId) => timeouts.push(hookId));
    manager.registerBeforeHook('fast-before', async () => undefined);

    await manager.executeBeforeHooks(makeContext());
    await vi.advanceTimersByTimeAsync(HOOK_TIMEOUT_MS * 3);

    expect(timeouts, 'hook:timeout émis pour un hook réussi').toEqual([]);
  });

  it('un hook after asynchrone qui réussit n’émet jamais hook:timeout', async () => {
    const timeouts: string[] = [];
    manager.on('hook:timeout', (_stage, hookId) => timeouts.push(hookId));
    manager.registerAfterHook(
      'fast-after',
      async (_ctx: ToolHookContext, result: ToolHookResult) => result
    );

    await manager.executeAfterHooks(makeContext(), { success: true, output: 'ok' });
    await vi.advanceTimersByTimeAsync(HOOK_TIMEOUT_MS * 3);

    expect(timeouts, 'hook:timeout émis pour un hook réussi').toEqual([]);
  });

  it('témoin : un hook réellement trop lent émet toujours hook:timeout', async () => {
    const timeouts: string[] = [];
    manager.on('hook:timeout', (_stage, hookId) => timeouts.push(hookId));
    manager.registerBeforeHook('slow-before', () => new Promise<void>(() => undefined));

    const run = manager.executeBeforeHooks(makeContext());
    await vi.advanceTimersByTimeAsync(HOOK_TIMEOUT_MS + 1);
    await run;

    expect(timeouts).toEqual(['slow-before']);
  });
});
