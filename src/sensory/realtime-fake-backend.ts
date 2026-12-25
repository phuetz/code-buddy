/** Deterministic in-memory backend for controller tests and a future synthetic bench. */
import type { HeardRealtimeItem, RealtimeAudioDelta, RealtimeBackend, RealtimeTurnKey } from './realtime-controller.js';

export class FakeRealtimeBackend implements RealtimeBackend {
  private onDelta?: (delta: RealtimeAudioDelta) => void;
  private onDisconnect?: () => void;
  readonly cancellations: RealtimeTurnKey[] = [];
  readonly truncations: Array<RealtimeTurnKey & { itemId: string; consumedFrames: number }> = [];
  inputBytes = 0;
  restored: HeardRealtimeItem[] = [];
  constructor(private readonly maxLogItems: number) {
    if (!Number.isSafeInteger(maxLogItems) || maxLogItems < 1) throw new Error('Invalid log bound');
  }
  async open(onDelta: (delta: RealtimeAudioDelta) => void, onDisconnect: () => void): Promise<void> {
    this.onDelta = onDelta; this.onDisconnect = onDisconnect;
  }
  async sendInput(frame: Uint8Array, signal: AbortSignal): Promise<void> {
    if (signal.aborted) throw new Error('Input interrupted');
    this.inputBytes += frame.length;
  }
  async cancel(key: RealtimeTurnKey): Promise<void> {
    this.cancellations.push({ ...key });
    if (this.cancellations.length > this.maxLogItems) this.cancellations.shift();
  }
  async truncate(key: RealtimeTurnKey, itemId: string, consumedFrames: number): Promise<void> {
    this.truncations.push({ ...key, itemId, consumedFrames });
    if (this.truncations.length > this.maxLogItems) this.truncations.shift();
  }
  async restore(items: readonly HeardRealtimeItem[]): Promise<void> { this.restored = items.map(item => ({ ...item })); }
  async close(): Promise<void> { this.onDelta = undefined; this.onDisconnect = undefined; }
  emit(delta: RealtimeAudioDelta): void { this.onDelta?.(delta); }
  disconnect(): void { this.onDisconnect?.(); }
}
