import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { resetPermissionModeManager } from '../../src/security/permission-modes.js';
import { TaskTimeoutClock } from '../../src/concurrency/task-timeout-clock.js';
let service: ConfirmationService;
const originalTTY = process.stdin.isTTY;
const tick = () => new Promise<void>(resolve => setImmediate(resolve));
beforeEach(() => {
  resetPermissionModeManager();
  Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
  vi.stubEnv('CODEBUDDY_HEADLESS', 'false');
  service = new ConfirmationService();
});
afterEach(() => { service.dispose(); vi.unstubAllEnvs(); Object.defineProperty(process.stdin, 'isTTY', { value: originalTTY, configurable: true }); });
const request = (filename: string) => service.requestConfirmation({ operation: 'edit', filename, forcePrompt: true }, 'file');
it('displays A then B and settles each answer exactly once', async () => {
  const shown: string[] = []; const settled: string[] = [];
  service.on('confirmation-requested', options => shown.push(options.filename));
  const a = request('a.txt').then(result => { settled.push(`a:${result.confirmed}`); });
  const b = request('b.txt').then(result => { settled.push(`b:${result.confirmed}`); });
  await tick(); await tick();
  expect(shown).toEqual(['a.txt']);
  service.confirmOperation(true);
  service.confirmOperation(true); // Duplicate before the next dialog is shown.
  await tick(); await tick();
  expect(settled).toEqual(['a:true']);
  expect(shown).toEqual(['a.txt', 'b.txt']);
  service.rejectOperation('no');
  await Promise.all([a, b]);
  expect(settled).toEqual(['a:true', 'b:false']);
  expect(service.isPending()).toBe(false);
});
it.each(['dispose', 'resetSession'] as const)('%s denies every pending request and suppresses queued displays', async method => {
  const results: boolean[] = []; const shown: string[] = [];
  service.on('confirmation-requested', options => shown.push(options.filename));
  void request('a.txt').then(result => results.push(result.confirmed));
  void request('b.txt').then(result => results.push(result.confirmed));
  await tick(); await tick();
  service[method]();
  await tick(); await tick();
  expect(results).toEqual([false, false]);
  expect(shown).toEqual(['a.txt']);
  expect(service.isPending()).toBe(false);
});

it('ignores a late answer to A after B is displayed', async () => {
  const shown: Array<{ requestId?: string }> = [];
  const results: boolean[] = [];
  service.on('confirmation-requested', options => shown.push(options));
  void request('a.txt');
  void request('b.txt').then(result => results.push(result.confirmed));
  await tick(); await tick();
  const a = shown[0]?.requestId;
  expect(a).toEqual(expect.any(String));
  service.confirmOperation(true, false, a);
  await tick(); await tick();
  service.confirmOperation(true, false, a);
  await tick();
  expect(results).toEqual([]);
  service.rejectOperation('B denied', shown[1]?.requestId);
  await tick();
  expect(results).toEqual([false]);
});

it('settles an identified queued request out of order without consuming A', async () => {
  const results: string[] = [];
  void service.requestConfirmation({ operation: 'edit', filename: 'a.txt', forcePrompt: true, requestId: 'A' }).then(r => results.push(`A:${r.confirmed}`));
  void service.requestConfirmation({ operation: 'edit', filename: 'b.txt', forcePrompt: true, requestId: 'B' }).then(r => results.push(`B:${r.confirmed}`));
  await tick(); await tick();
  service.rejectOperation('B expired', 'B');
  await tick();
  expect(results).toEqual(['B:false']);
  service.confirmOperation(true, false, 'A');
  await tick();
  expect(results).toEqual(['B:false', 'A:true']);
});

it.each(['dispose', 'resetSession'] as const)('%s settles GUI requests even when the bridge never answers', async method => {
  const results: boolean[] = [];
  service.setInteractiveBridge(() => new Promise(() => {}));
  void request('a.txt').then(r => results.push(r.confirmed));
  void request('b.txt').then(r => results.push(r.confirmed));
  await tick();
  service[method]();
  await tick();
  expect(results).toEqual([false, false]);
});

it('does not retain a late GUI allow-always grant after reset', async () => {
  let answer!: (result: { confirmed: boolean; dontAskAgain: boolean }) => void;
  service.setInteractiveBridge(() => new Promise(resolve => { answer = resolve; }));
  const options = { operation: 'edit', filename: 'late.txt' };
  const pending = service.requestConfirmation(options);
  service.resetSession();
  expect((await pending).confirmed).toBe(false);
  answer({ confirmed: true, dontAskAgain: true });
  await tick();
  const bridge = vi.fn(async () => ({ confirmed: false }));
  service.setInteractiveBridge(bridge);
  expect((await service.requestConfirmation(options)).confirmed).toBe(false);
  expect(bridge).toHaveBeenCalledOnce();
});

it('rejects an identified GUI request without waiting for its bridge', async () => {
  service.setInteractiveBridge(() => new Promise(() => {}));
  const pending = service.requestConfirmation({ operation: 'edit', filename: 'x', forcePrompt: true, requestId: 'GUI' });
  service.rejectOperation('timed out', 'GUI');
  expect(await pending).toMatchObject({ confirmed: false, requestId: 'GUI', feedback: 'timed out' });
});

it('resumes the task timeout when a disconnected bridge never returns', async () => {
  const clock = new TaskTimeoutClock();
  service.setInteractiveBridge(() => new Promise(() => {}));
  const pending = clock.run(() => request('clock.txt'));
  expect(clock.paused).toBe(true);
  service.resetSession();
  expect((await pending).confirmed).toBe(false);
  expect(clock.paused).toBe(false);
});

it.each([true, false])('keeps the first terminal decision (%s) if a contradictory duplicate arrives immediately', async confirmed => {
  const pending = service.requestConfirmation({ operation: 'edit', filename: 'once', forcePrompt: true, requestId: 'once' });
  await tick(); await tick();
  service.confirmOperation(confirmed, false, 'once');
  service.confirmOperation(!confirmed, false, 'once');
  expect((await pending).confirmed).toBe(confirmed);
});

it('only lets a refusal settle a request still under bridge review', async () => {
  let bridgeAsked = 0;
  service.setInteractiveBridge(() => { bridgeAsked++; return new Promise(() => {}); });
  let settled: boolean | undefined;
  const pending = service.requestConfirmation(
    { operation: 'edit', filename: 'bridge.txt', forcePrompt: true, requestId: 'bridge-1' }, 'file',
  ).then(result => { settled = result.confirmed; return result; });
  await tick(); await tick();
  expect(bridgeAsked).toBe(1);
  service.confirmOperation(true, false, 'bridge-1');
  await tick(); await tick();
  expect(settled).toBeUndefined();
  service.rejectOperation('cancelled', 'bridge-1');
  const result = await pending;
  expect(result).toMatchObject({ confirmed: false, requestId: 'bridge-1' });
  service.setInteractiveBridge(null);
});

it.each([true, false])('waits for the bridge decision (%s) after an out-of-band approval', async confirmed => {
  let answer!: (result: { confirmed: boolean }) => void;
  const bridge = vi.fn(() => new Promise<{ confirmed: boolean }>(resolve => { answer = resolve; }));
  service.setInteractiveBridge(bridge);
  let settled = false;
  const pending = service.requestConfirmation({ operation: 'edit', filename: 'review.txt', requestId: 'review' })
    .then(result => { settled = true; return result; });
  await tick();
  service.confirmOperation(true, true, 'review');
  await tick();
  expect(settled).toBe(false);
  answer({ confirmed });
  expect(await pending).toMatchObject({ confirmed, requestId: 'review' });
  service.setInteractiveBridge(async () => ({ confirmed: false }));
  expect((await service.requestConfirmation({ operation: 'edit', filename: 'next.txt' })).confirmed).toBe(false);
});

it('rejects a reused ID after completion so a late answer cannot approve another request', async () => {
  const first = service.requestConfirmation({ operation: 'edit', filename: 'first', forcePrompt: true, requestId: 'old' });
  await tick(); await tick();
  service.confirmOperation(true, false, 'old');
  expect((await first).confirmed).toBe(true);
  let result: { confirmed: boolean; feedback?: string } | undefined;
  void service.requestConfirmation({ operation: 'edit', filename: 'second', forcePrompt: true, requestId: 'old' }).then(r => { result = r; });
  await tick(); await tick();
  expect(result).toMatchObject({ confirmed: false, feedback: 'Duplicate confirmation request ID' });
});

it('rejects immediate reuse while the first request is settling', async () => {
  const first = service.requestConfirmation({ operation: 'edit', filename: 'first', forcePrompt: true, requestId: 'reused' });
  await tick(); await tick();
  service.confirmOperation(true, false, 'reused');
  const second = await service.requestConfirmation({ operation: 'edit', filename: 'second', forcePrompt: true, requestId: 'reused' });
  expect(second).toMatchObject({ confirmed: false, feedback: 'Duplicate confirmation request ID' });
  expect((await first).confirmed).toBe(true);
});

it('does not reuse an ID after a session reset', async () => {
  const first = service.requestConfirmation({ operation: 'edit', filename: 'first', forcePrompt: true, requestId: 'reset-id' });
  await tick(); await tick();
  service.resetSession();
  expect((await first).confirmed).toBe(false);
  expect(await service.requestConfirmation({ operation: 'edit', filename: 'second', forcePrompt: true, requestId: 'reset-id' }))
    .toMatchObject({ confirmed: false, feedback: 'Duplicate confirmation request ID' });
});
