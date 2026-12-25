/**
 * withStallGuard only closed the provider stream in its `catch`. When the
 * consumer stopped early (agent-executor `break`s out of the stream when a
 * steering message arrives during text), `return()` completed the guard
 * without reaching the `catch`, so the provider generator was never closed:
 * its `finally` (abort of the HTTP request) never ran and the backend kept
 * generating for nobody.
 */
import { describe, it, expect } from 'vitest';
import { withStallGuard } from '../../src/utils/stream-stall-guard.js';
import { withLlmStreamRetry } from '../../src/codebuddy/llm-retry.js';

function trackedProvider(): { stream: AsyncGenerator<number>; closed: () => boolean } {
  let closed = false;
  async function* provider(): AsyncGenerator<number> {
    try {
      for (let i = 0; i < 100; i++) {
        yield i;
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
    } finally {
      closed = true;
    }
  }
  return { stream: provider(), closed: () => closed };
}

describe('withStallGuard closes the provider stream when the consumer stops early', () => {
  it('on a direct break', async () => {
    const tracked = trackedProvider();
    for await (const value of withStallGuard(tracked.stream, 5_000)) {
      if (value === 2) break;
    }
    expect(tracked.closed()).toBe(true);
  });

  it('through withLlmStreamRetry, as the agent loop consumes it', async () => {
    const tracked = trackedProvider();
    for await (const event of withLlmStreamRetry(() => withStallGuard(tracked.stream, 5_000), { maxRetries: 0 })) {
      if (event.type === 'value' && event.value === 2) break;
    }
    expect(tracked.closed()).toBe(true);
  });
});
