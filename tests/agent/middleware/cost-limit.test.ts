import { describe, expect, it } from 'vitest';
import { CostLimitMiddleware } from '../../../src/agent/middleware/cost-limit.js';
import { MiddlewarePipeline } from '../../../src/agent/middleware/pipeline.js';
import type { MiddlewareContext } from '../../../src/agent/middleware/types.js';

function context(sessionCost: number): MiddlewareContext {
  return {
    sessionCost, sessionCostLimit: 10, toolRound: 0, maxToolRounds: 4,
    inputTokens: 0, outputTokens: 0, history: [], messages: [], isStreaming: false,
  };
}

describe('session cost limit', () => {
  it('stops before the model request, including the first round without tools', async () => {
    const pipeline = new MiddlewarePipeline().use(new CostLimitMiddleware({
      isSessionCostLimitReached: () => true,
    }));
    expect(await pipeline.runBeforeTurn(context(10))).toMatchObject({
      action: 'stop', message: expect.stringContaining('Session cost limit reached'),
    });
    expect((await pipeline.runAfterTurn(context(10))).action).toBe('stop');
  });

  it('warns once while above the threshold, even across task resets', async () => {
    const pipeline = new MiddlewarePipeline().use(new CostLimitMiddleware({
      isSessionCostLimitReached: () => false,
    }));
    expect((await pipeline.runBeforeTurn(context(8))).action).toBe('continue');
    expect((await pipeline.runAfterTurn(context(8))).action).toBe('warn');
    expect((await pipeline.runAfterTurn(context(8.5))).action).toBe('continue');
    pipeline.resetForNewTask();
    expect((await pipeline.runAfterTurn(context(9))).action).toBe('continue');
    pipeline.resetForNewTask();
    expect((await pipeline.runBeforeTurn(context(1))).action).toBe('continue');
    expect((await pipeline.runAfterTurn(context(8))).action).toBe('warn');
  });

  it('honours a new configured threshold and still stops after a warning', () => {
    let ratio = 0.5;
    let reached = false;
    const middleware = new CostLimitMiddleware({
      isSessionCostLimitReached: () => reached, warningRatio: () => ratio,
    });
    expect(middleware.afterTurn(context(5)).action).toBe('warn');
    ratio = 0.8;
    expect(middleware.afterTurn(context(6)).action).toBe('continue');
    expect(middleware.afterTurn(context(8)).action).toBe('warn');
    ratio = 0.9;
    expect(middleware.afterTurn(context(9)).action).toBe('warn');
    expect(middleware.afterTurn(context(9.5)).action).toBe('continue');
    reached = true;
    expect(middleware.afterTurn(context(10)).action).toBe('stop');
  });
});
