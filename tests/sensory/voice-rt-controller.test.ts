import { afterEach, describe, expect, it, vi } from 'vitest';
import { RealtimeController, type RealtimeAudioDelta, type RealtimeTurnKey } from '../../src/sensory/realtime-controller.js';
import { FakeRealtimeBackend } from '../../src/sensory/realtime-fake-backend.js';
import { ConfirmationService } from '../../src/utils/confirmation-service.js';
import { parseRealtimeConfig } from '../../src/sensory/realtime-config.js';

const bounds = { maxInputBytes: 8, maxOutputBytes: 16, maxHistoryChars: 100, maxItemsPerTurn: 4, maxToolArgsChars: 100 };
function delta(key: RealtimeTurnKey, itemId: string, text: string, bytes = 4) {
  return { ...key, itemId, text, pcm: new Uint8Array(bytes).fill(1) };
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

describe('noyau expérimental des tours realtime', () => {
  it('validates the fake backend JSON strictly, including nested keys and PCM sizes', () => {
    const config = { version: 1, backend: 'fake', audio: { sampleRateHz: 16000, maxInputBytes: 8, maxOutputBytes: 16 },
      limits: { maxHistoryChars: 100, maxItemsPerTurn: 4, maxLogItems: 16, maxToolArgsChars: 100 } };
    expect(parseRealtimeConfig(JSON.stringify(config))).toEqual(config);
    expect(() => parseRealtimeConfig(JSON.stringify({ ...config, unexpected: true }))).toThrow();
    expect(() => parseRealtimeConfig(JSON.stringify({ ...config, audio: { ...config.audio, secret: 'x' } }))).toThrow();
    expect(() => parseRealtimeConfig(JSON.stringify({ ...config, audio: { ...config.audio, maxOutputBytes: 3 } }))).toThrow();
    expect(() => parseRealtimeConfig(JSON.stringify({ ...config, audio: { ...config.audio, sampleRateHz: 123 } }))).toThrow();
    expect(() => parseRealtimeConfig('{')).toThrow();
  });
  it('rejects late audio, makes cancellation idempotent, and retains only fully consumed text', async () => {
    const backend = new FakeRealtimeBackend(16), controller = new RealtimeController(backend, bounds);
    await controller.open();
    const turn = controller.startTurn('turn-1');
    backend.emit(delta(turn.key, 'item-1', 'entendu'));
    backend.emit(delta(turn.key, 'item-2', 'non entendu'));
    expect(controller.peekOutput(4)).toEqual(new Uint8Array([1, 1, 1, 1]));
    controller.consume(4);
    controller.consume(2);
    const a = controller.interrupt(), b = controller.interrupt();
    expect(turn.signal.aborted).toBe(true);
    backend.emit(delta(turn.key, 'item-3', 'tardif'));
    await Promise.all([a, b]);
    expect(controller.pendingOutputBytes).toBe(0);
    expect(backend.cancellations).toHaveLength(1);
    expect(backend.truncations).toEqual([
      { ...turn.key, itemId: 'item-1', consumedFrames: 2 },
      { ...turn.key, itemId: 'item-2', consumedFrames: 1 },
    ]);
    expect(controller.history()).toEqual([{ itemId: 'item-1', text: 'entendu' }]);
    await controller.close();
  });

  it('truncates after generation is complete, and requires explicit reconnect after disconnect', async () => {
    const backend = new FakeRealtimeBackend(16), controller = new RealtimeController(backend, bounds);
    await controller.open();
    const turn = controller.startTurn('turn-2');
    backend.emit(delta(turn.key, 'item-1', 'dit'));
    controller.consume(4);
    backend.emit(delta(turn.key, 'item-2', 'reste'));
    controller.generationComplete(turn.key);
    await controller.interrupt();
    expect(backend.truncations).toContainEqual({ ...turn.key, itemId: 'item-2', consumedFrames: 0 });
    const next = controller.startTurn('turn-3');
    backend.disconnect();
    expect(next.signal.aborted).toBe(true);
    expect(() => controller.startTurn('turn-4')).toThrow();
    await controller.open();
    expect(backend.restored).toEqual([{ itemId: 'item-1', text: 'dit' }]);
    await controller.close();
  });

  it('enforces bounds on both input and output, including the unplayed item on overflow', async () => {
    const backend = new FakeRealtimeBackend(16), controller = new RealtimeController(backend, bounds);
    await controller.open();
    await expect(controller.sendInput(new Uint8Array(10))).rejects.toThrow();
    await controller.sendInput(new Uint8Array(8));
    expect(backend.inputBytes).toBe(8);
    const turn = controller.startTurn('turn-4');
    backend.emit(delta(turn.key, 'item-1', 'un', 16));
    backend.emit(delta(turn.key, 'item-2', 'deux', 2));
    expect(turn.signal.aborted).toBe(true);
    expect(controller.pendingOutputBytes).toBe(0);
    await controller.interrupt();
    expect(backend.truncations).toContainEqual({ ...turn.key, itemId: 'item-1', consumedFrames: 0 });
    expect(backend.truncations).toContainEqual({ ...turn.key, itemId: 'item-2', consumedFrames: 0 });
    await controller.close();
  });

  it('aborts pending capture on disconnect and waits for it before reconnecting', async () => {
    const backend = new FakeRealtimeBackend(16), controller = new RealtimeController(backend, bounds);
    vi.spyOn(backend, 'sendInput').mockImplementation((_frame, signal) => new Promise<void>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('disconnected')), { once: true });
    }));
    await controller.open();
    const pending = controller.sendInput(new Uint8Array(4));
    backend.disconnect();
    await expect(controller.open()).rejects.toThrow();
    await expect(pending).rejects.toThrow();
    await controller.open();
    await controller.close();
  });

  it('attempts truncation even when cancellation fails, and requires a reconnect', async () => {
    const backend = new FakeRealtimeBackend(16), controller = new RealtimeController(backend, bounds);
    vi.spyOn(backend, 'cancel').mockRejectedValue(new Error('connection lost'));
    await controller.open();
    const turn = controller.startTurn('failure');
    backend.emit(delta(turn.key, 'item-1', 'non dit'));
    await expect(controller.interrupt()).rejects.toThrow('reconnect required');
    expect(backend.truncations).toContainEqual({ ...turn.key, itemId: 'item-1', consumedFrames: 0 });
    expect(() => controller.startTurn('another')).toThrow();
    await controller.open();
    expect(backend.restored).toEqual([]);
    await controller.close();
  });

  it('reports a disconnect racing with cancellation instead of claiming success', async () => {
    const backend = new FakeRealtimeBackend(16), controller = new RealtimeController(backend, bounds);
    let release!: () => void;
    vi.spyOn(backend, 'cancel').mockImplementation(() => new Promise<void>(r => { release = r; }));
    await controller.open();
    const turn = controller.startTurn('cancel-race');
    backend.emit(delta(turn.key, 'item-1', 'sample'));
    const cancelling = controller.interrupt();
    backend.disconnect(); release();
    await expect(cancelling).rejects.toThrow('reconnect required');
    await controller.open();
    expect(backend.restored).toEqual([]);
    await controller.close();
  });

  it('ignores callbacks from a previous session after explicit reconnection', async () => {
    const backend = new FakeRealtimeBackend(16), controller = new RealtimeController(backend, bounds);
    const callbacks: Array<(value: RealtimeAudioDelta) => void> = [];
    const open = backend.open.bind(backend);
    vi.spyOn(backend, 'open').mockImplementation(async (onDelta, onDisconnect) => {
      callbacks.push(onDelta); await open(onDelta, onDisconnect);
    });
    await controller.open();
    controller.startTurn('same');
    backend.disconnect(); await controller.open();
    const current = controller.startTurn('same');
    callbacks[0]!(delta(current.key, 'forged-old', 'late'));
    expect(controller.pendingOutputBytes).toBe(0);
    backend.emit(delta(current.key, 'current', 'fresh'));
    expect(controller.pendingOutputBytes).toBe(4);
    await controller.close();
  });

  it('uses ConfirmationService and drops a tool result after cancellation', async () => {
    const backend = new FakeRealtimeBackend(16);
    const confirm = vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({ confirmed: true });
    let release!: (value: string) => void;
    let started!: () => void;
    const startedPromise = new Promise<void>(r => { started = r; });
    let usedSignal: AbortSignal | undefined;
    const controller = new RealtimeController(backend, bounds, { execute: async (_name, _args, signal) => {
      usedSignal = signal; started();
      return new Promise<string>(r => { release = r; });
    } });
    await controller.open();
    const turn = controller.startTurn('tool-turn');
    const result = controller.invokeTool(turn.key, 'synthetic_tool', { count: 1 });
    await startedPromise;
    expect(usedSignal).toBe(turn.signal);
    await controller.interrupt(); release('late');
    expect(await result).toBeUndefined();
    expect(confirm).toHaveBeenCalledWith(expect.objectContaining({ toolName: 'synthetic_tool', toolArgs: { count: 1 } }), 'tool');
    await controller.close();
  });

  it('does not run a refused tool', async () => {
    const backend = new FakeRealtimeBackend(16);
    const run = vi.fn(async () => 'not allowed');
    const controller = new RealtimeController(backend, bounds, { execute: run });
    vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({ confirmed: false });
    await controller.open();
    const turn = controller.startTurn('refused');
    expect(await controller.invokeTool(turn.key, 'synthetic_tool', {})).toBeUndefined();
    expect(run).not.toHaveBeenCalled();
    await controller.close();
  });

  it('binds the authorized argument snapshot and refuses tools without a host executor', async () => {
    const backend = new FakeRealtimeBackend(16);
    const execute = vi.fn(async () => 'ok');
    const controller = new RealtimeController(backend, bounds, { execute });
    let approve!: (result: { confirmed: boolean }) => void;
    vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockImplementation(() =>
      new Promise(resolve => { approve = resolve; }));
    await controller.open();
    const turn = controller.startTurn('snapshot');
    const args = { path: 'original' };
    const pending = controller.invokeTool(turn.key, 'view_file', args);
    args.path = 'changed'; approve({ confirmed: true });
    expect(await pending).toBe('ok');
    expect(execute).toHaveBeenCalledWith('view_file', { path: 'original' }, turn.signal);
    await controller.close();
    const closed = new RealtimeController(new FakeRealtimeBackend(16), bounds);
    await closed.open();
    const other = closed.startTurn('no-executor');
    expect(await closed.invokeTool(other.key, 'view_file', {})).toBeUndefined();
    await closed.close();
  });

  it('uses the real permission service and refuses a keyed action without an approval channel', async () => {
    vi.stubEnv('CODEBUDDY_HEADLESS', 'true');
    const service = ConfirmationService.getInstance();
    service.setSessionFlag('allOperations', true);
    const backend = new FakeRealtimeBackend(16);
    const execute = vi.fn(async () => 'not allowed');
    const controller = new RealtimeController(backend, bounds, { execute });
    try {
      await controller.open();
      const turn = controller.startTurn('real-confirmation');
      expect(await controller.invokeTool(turn.key, 'create_file', { path: 'synthetic.txt' })).toBeUndefined();
      expect(execute).not.toHaveBeenCalled();
    } finally { service.setSessionFlag('allOperations', false); await controller.close(); }
  });

  it('aborts an outstanding tool when a completed turn is explicitly ended', async () => {
    const backend = new FakeRealtimeBackend(16);
    let release!: (value: string) => void;
    let started!: () => void;
    const ready = new Promise<void>(r => { started = r; });
    const controller = new RealtimeController(backend, bounds, { execute: async () => {
      started(); return new Promise<string>(r => { release = r; });
    } });
    vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({ confirmed: true });
    await controller.open();
    const turn = controller.startTurn('finished');
    const pending = controller.invokeTool(turn.key, 'view_file', {});
    await ready;
    controller.generationComplete(turn.key); controller.endTurn(turn.key);
    expect(turn.signal.aborted).toBe(true);
    release('late'); expect(await pending).toBeUndefined();
    await controller.close();
  });

  it('treats an abort-aware tool rejection as cancellation', async () => {
    const backend = new FakeRealtimeBackend(16);
    let started!: () => void;
    const ready = new Promise<void>(r => { started = r; });
    const controller = new RealtimeController(backend, bounds, { execute: async (_name, _args, signal) => {
      started(); return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
    } });
    vi.spyOn(ConfirmationService.getInstance(), 'requestConfirmation').mockResolvedValue({ confirmed: true });
    await controller.open();
    const turn = controller.startTurn('abort-tool');
    const pending = controller.invokeTool(turn.key, 'view_file', {});
    await ready; await controller.interrupt();
    expect(await pending).toBeUndefined();
    await controller.close();
  });
});
