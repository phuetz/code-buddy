import { afterEach, expect, it, vi } from 'vitest';
import { TelegramRunWidget } from '../../src/channels/telegram/widget-run.js';
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });
it('coalesces updates, serializes sends and always flushes the final state', async () => {
  vi.useFakeTimers(); vi.stubEnv('CODEBUDDY_TELEGRAM_WIDGETS', 'true');
  const calls: Array<{ at: number; data: string }> = [];
  const target = {
    sendWidget: vi.fn(async (_chat, options) => { calls.push({ at: Date.now(), data: options.chat_data }); return { message_id: 3 }; }),
    editMessageWidgetData: vi.fn(async (_chat, _id, data) => { calls.push({ at: Date.now(), data: data.chat_data }); return true; }),
    send: vi.fn(async () => ({ success: true })), warnWidgetFallback: vi.fn(),
  };
  const run = new TelegramRunWidget(target, '42');
  await run.start();
  for (let i = 0; i < 8; i++) run.observe({ type: 'tool_calls', toolCalls: [{ id: String(i), type: 'function', function: { name: 'bash', arguments: '{"secret":"never"}' } }] });
  await vi.advanceTimersByTimeAsync(1000);
  const done = run.finish('completed', 0.25);
  await vi.advanceTimersByTimeAsync(1000); await done;
  expect(calls).toHaveLength(3);
  expect(calls[1]!.at - calls[0]!.at).toBeGreaterThanOrEqual(1000);
  expect(calls[2]!.at - calls[1]!.at).toBeGreaterThanOrEqual(1000);
  expect(JSON.parse(calls[2]!.data)).toMatchObject({ status: 'completed', step: 8, cost: 0.25 });
  expect(JSON.stringify(calls)).not.toContain('secret');
  expect(vi.getTimerCount()).toBe(0);
});
it('falls back after an edit failure and leaves no work pending', async () => {
  vi.useFakeTimers();
  const target = { sendWidget: vi.fn(async () => ({ message_id: 1 })), editMessageWidgetData: vi.fn(async () => { throw new Error('offline'); }), send: vi.fn(async () => ({})), warnWidgetFallback: vi.fn() };
  const run = new TelegramRunWidget(target, '42'); await run.start();
  const done = run.finish('failed'); await vi.advanceTimersByTimeAsync(1000); await done;
  expect(target.warnWidgetFallback).toHaveBeenCalledTimes(1);
  expect(target.send).toHaveBeenCalledWith({ channelId: '42', content: 'Code Buddy : failed · 0 étape(s)' });
  expect(vi.getTimerCount()).toBe(0);
});
it('clears a completed tool and records its result without arguments or output', async () => {
  vi.useFakeTimers();
  const tracker = { startRun: vi.fn(() => ({ id: 'run' })), addStep: vi.fn(() => ({ stepId: 'step' })), updateUsage: vi.fn(), endRun: vi.fn(), completeStep: vi.fn() };
  const target = { sendWidget: vi.fn(async () => ({ message_id: 1 })), editMessageWidgetData: vi.fn(async () => true), send: vi.fn(async () => ({})), warnWidgetFallback: vi.fn() };
  const run = new TelegramRunWidget(target, '42', tracker as unknown as import('../../src/channels/pro/run-tracker.js').RunTracker);
  await run.start();
  const toolCall = { id: 'call', type: 'function' as const, function: { name: 'bash', arguments: 'private' } };
  run.observe({ type: 'tool_calls', toolCalls: [toolCall] });
  run.observe({ type: 'tool_result', toolCall, toolResult: { success: true, output: 'private' } });
  await vi.advanceTimersByTimeAsync(1000);
  expect(JSON.parse(target.editMessageWidgetData.mock.calls[0]![2].chat_data).tool).toBe('');
  expect(tracker.completeStep).toHaveBeenCalledWith('run', 'step', '', true);
  const final = run.finish('completed'); await vi.advanceTimersByTimeAsync(1000); await final;
});
