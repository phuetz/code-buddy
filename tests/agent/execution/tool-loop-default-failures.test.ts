import { describe, expect, it } from 'vitest';
import { loadToolLoopGuardOptions, ToolLoopGuard } from '../../../src/agent/execution/tool-loop-guard.js';

const observation = (index: number, argumentsJson = '{"path":"missing.ts","start":1}') => ({
  name: 'view_file', argumentsJson, result: { success: false, error: `missing at attempt ${index}` },
});

describe('default identical failure circuit breaker', () => {
  it('warns after two failures and stops after three, even with changing error text and key order', () => {
    const guard = new ToolLoopGuard(loadToolLoopGuardOptions(() => null));
    expect(guard.observe(observation(1)).action).toBe('none');
    expect(guard.observe(observation(2, '{"start":1,"path":"missing.ts"}'))).toMatchObject({
      action: 'warn', kind: 'exact_failure', repetitions: 2,
    });
    expect(guard.observe(observation(3))).toMatchObject({ action: 'stop', kind: 'exact_failure', repetitions: 3 });
    expect(guard.hasStopped).toBe(true);
  });

  it('allows corrected arguments and resets a signature after success', () => {
    const guard = new ToolLoopGuard();
    expect(guard.observe(observation(1)).action).toBe('none');
    expect(guard.observe(observation(2, '{"path":"other.ts"}')).action).toBe('none');
    guard.observe({ ...observation(3), result: { success: true, output: 'recovered' } });
    expect(guard.observe(observation(4)).action).toBe('none');
    expect(guard.observe(observation(5)).action).toBe('warn');
  });

  it('keeps explicit TOML opt-out and operator thresholds', () => {
    const options = loadToolLoopGuardOptions(() => `
[tool_loop_guardrails.warn_after]
exact_failure = 0
[tool_loop_guardrails.hard_stop_after]
exact_failure = 0
`);
    const guard = new ToolLoopGuard(options);
    expect(Array.from({ length: 6 }, (_, i) => guard.observe(observation(i)).action)).toEqual(Array(6).fill('none'));
    const configured = new ToolLoopGuard({ guardrails: { warn_after: { exact_failure: 3 }, hard_stop_after: { exact_failure: 4 } } });
    expect(Array.from({ length: 4 }, (_, i) => configured.observe(observation(i)).action)).toEqual(['none', 'none', 'warn', 'stop']);
  });
});
