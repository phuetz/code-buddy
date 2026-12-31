/** Closing the `reason` stream does not stop its background search: the turn signal does. */
import { expect, it, vi } from 'vitest';
import { TreeOfThoughtReasoner } from '../../src/agent/reasoning/tree-of-thought.js';
import { runWithTurnSignal, streamWithTurnSignal } from '../../src/utils/turn-cancellation.js';

it('makes no model call after the cancellation', async () => {
  const controller = new AbortController();
  const reasoner = new TreeOfThoughtReasoner('clé-de-test', 'http://127.0.0.1:9', { model: 'm' });
  let calls = 0;
  const step = async () => {
    calls += 1;
    if (calls === 1) controller.abort();
    await new Promise(resolve => setTimeout(resolve, 5));
    return [];
  };
  const internals = reasoner as unknown as Record<string, unknown>;
  internals.generateThoughts = vi.fn(step);
  internals.evaluateThought = vi.fn(async () => { calls += 1; return 0.5; });
  internals.refineThought = vi.fn(step);
  const stream = streamWithTurnSignal(controller.signal, reasoner.solveStreaming({ description: 'x' }));
  await runWithTurnSignal(controller.signal, async () => {
    try {
      for (let next = await stream.next(); !next.done;) next = await stream.next();
    } catch { /* the cancelled search ends the stream */ }
  });
  await new Promise(resolve => setTimeout(resolve, 100));
  expect(calls).toBe(1);
});
