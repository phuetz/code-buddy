/** Experimental turn core. No microphone, speaker, network or environment is opened here. */
import { ConfirmationService } from '../utils/confirmation-service.js';

export interface RealtimeTurnKey { turnId: string; revision: number }
export interface RealtimeAudioDelta extends RealtimeTurnKey {
  itemId: string;
  /** PCM16 mono. Text must correspond exactly to this complete audio delta. */
  pcm: Uint8Array;
  text: string;
}
export interface HeardRealtimeItem { itemId: string; text: string }
export interface RealtimeBackend {
  open(onDelta: (delta: RealtimeAudioDelta) => void, onDisconnect: () => void): Promise<void>;
  sendInput(frame: Uint8Array, signal: AbortSignal): Promise<void>;
  cancel(key: RealtimeTurnKey): Promise<void>;
  truncate(key: RealtimeTurnKey, itemId: string, consumedFrames: number): Promise<void>;
  restore(items: readonly HeardRealtimeItem[]): Promise<void>;
  close(): Promise<void>;
}
export interface RealtimeBounds { maxInputBytes: number; maxOutputBytes: number; maxHistoryChars: number; maxItemsPerTurn: number; maxToolArgsChars: number }
/** Supplied by the trusted host, never by a backend event. */
export interface RealtimeToolExecutor {
  execute(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<unknown>;
}
interface QueuedDelta extends RealtimeAudioDelta { offset: number }
interface CurrentTurn extends RealtimeTurnKey { abort: AbortController; consumed: Map<string, number>; items: Set<string>; cancelled: boolean; generated: boolean }

/** One owner for cancellation, playback accounting, late events and tool results. */
export class RealtimeController {
  private readonly bounds: Readonly<RealtimeBounds>;
  private connected = false;
  private opening = false;
  private sessionEpoch = 0;
  private sessionAbort = new AbortController();
  private revision = 0;
  private current?: CurrentTurn;
  private readonly output: QueuedDelta[] = [];
  private outputBytes = 0;
  private inputBytes = 0;
  private cancelling?: Promise<void>;
  private readonly heard: HeardRealtimeItem[] = [];
  private historyChars = 0;
  constructor(private readonly backend: RealtimeBackend, bounds: RealtimeBounds, private readonly tools?: RealtimeToolExecutor) {
    if (![bounds.maxInputBytes, bounds.maxOutputBytes].every(n => Number.isSafeInteger(n) && n >= 2 && n % 2 === 0)) {
      throw new Error('Invalid PCM bounds');
    }
    if (!Number.isSafeInteger(bounds.maxHistoryChars) || bounds.maxHistoryChars < 1) throw new Error('Invalid history bound');
    if (!Number.isSafeInteger(bounds.maxItemsPerTurn) || bounds.maxItemsPerTurn < 1) throw new Error('Invalid item bound');
    if (!Number.isSafeInteger(bounds.maxToolArgsChars) || bounds.maxToolArgsChars < 1) throw new Error('Invalid tool argument bound');
    this.bounds = Object.freeze({ ...bounds });
  }
  async open(): Promise<void> {
    if (this.connected || this.opening || this.cancelling || this.inputBytes) throw new Error('Session already open or closing');
    this.opening = true;
    const epoch = ++this.sessionEpoch;
    this.sessionAbort = new AbortController();
    try {
      if (epoch > 1) await this.backend.close();
      await this.backend.open(delta => { if (this.sessionEpoch === epoch) this.receive(delta); },
        () => { if (this.sessionEpoch === epoch) this.disconnected(); });
      await this.backend.restore(this.history());
      if (this.sessionEpoch !== epoch) throw new Error('Session disconnected while opening');
      this.connected = true;
    } catch (error) {
      if (this.sessionEpoch === epoch) this.disconnected();
      await this.backend.close(); throw error;
    } finally { this.opening = false; }
  }
  async close(): Promise<void> {
    this.disconnected();
    await this.backend.close();
  }
  private disconnected(): void {
    this.sessionEpoch++;
    this.connected = false;
    this.sessionAbort.abort();
    this.current?.abort.abort();
    this.current = undefined;
    this.revision++;
    this.output.length = 0;
    this.outputBytes = 0;
  }
  startTurn(turnId: string): { key: RealtimeTurnKey; signal: AbortSignal } {
    if (!this.connected || !/^[a-zA-Z0-9_-]{1,100}$/.test(turnId)) throw new Error('Session unavailable or invalid turn');
    if (this.current || this.cancelling) throw new Error('Previous turn still active');
    const turn = { turnId, revision: ++this.revision, abort: new AbortController(), consumed: new Map<string, number>(), items: new Set<string>(), cancelled: false, generated: false };
    this.current = turn;
    return { key: { turnId, revision: turn.revision }, signal: turn.abort.signal };
  }
  async sendInput(frame: Uint8Array): Promise<void> {
    if (!this.connected || frame.length === 0 || frame.length % 2 || this.inputBytes + frame.length > this.bounds.maxInputBytes) {
      throw new Error('Input unavailable or buffer full');
    }
    const signal = this.sessionAbort.signal;
    this.inputBytes += frame.length;
    try {
      await this.backend.sendInput(Uint8Array.from(frame), signal);
      if (signal.aborted) throw new Error('Input interrupted');
    }
    finally { this.inputBytes -= frame.length; }
  }
  private isCurrent(key: RealtimeTurnKey): boolean {
    return this.connected && this.current?.turnId === key.turnId && this.current.revision === key.revision && !this.current.abort.signal.aborted;
  }
  private receive(delta: RealtimeAudioDelta): void {
    if (!this.isCurrent(delta) || this.current?.generated) return;
    if (!(delta.pcm instanceof Uint8Array) || delta.pcm.length === 0 || delta.pcm.length % 2 ||
        typeof delta.text !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(delta.itemId)) {
      this.disconnected(); return;
    }
    if (!this.current!.items.has(delta.itemId) && this.current!.items.size >= this.bounds.maxItemsPerTurn) {
      this.disconnected(); return;
    }
    this.current!.items.add(delta.itemId);
    if (delta.text.length > this.bounds.maxHistoryChars || this.outputBytes + delta.pcm.length > this.bounds.maxOutputBytes) {
      // Overflow invalidates the turn instead of speaking a truncated stream silently.
      this.current?.abort.abort(); this.output.length = 0; this.outputBytes = 0;
      return;
    }
    this.output.push({ ...delta, pcm: Uint8Array.from(delta.pcm), offset: 0 });
    this.outputBytes += delta.pcm.length;
  }
  /** Copy only; the sink must observe the turn signal before writing it. */
  peekOutput(maxBytes: number): Uint8Array {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || maxBytes % 2) throw new Error('Invalid PCM request');
    const first = this.output[0];
    return first ? first.pcm.slice(first.offset, first.offset + maxBytes) : new Uint8Array();
  }
  /** Call only with the number of bytes actually consumed at the playback boundary. */
  consume(bytes: number): void {
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes % 2 || bytes > this.outputBytes || !this.current) {
      throw new Error('Invalid consumed PCM');
    }
    while (bytes > 0) {
      const chunk = this.output[0]!;
      const consumed = Math.min(bytes, chunk.pcm.length - chunk.offset);
      chunk.offset += consumed; bytes -= consumed; this.outputBytes -= consumed;
      this.current.consumed.set(chunk.itemId, (this.current.consumed.get(chunk.itemId) ?? 0) + consumed / 2);
      if (chunk.offset === chunk.pcm.length) {
        if (chunk.text) {
          this.heard.push({ itemId: chunk.itemId, text: chunk.text });
          this.historyChars += chunk.text.length;
          while (this.historyChars > this.bounds.maxHistoryChars) this.historyChars -= this.heard.shift()!.text.length;
        }
        this.output.shift();
      }
    }
  }
  get pendingOutputBytes(): number { return this.outputBytes; }
  history(): HeardRealtimeItem[] { return this.heard.map(item => ({ ...item })); }
  generationComplete(key: RealtimeTurnKey): void { if (this.isCurrent(key)) this.current!.generated = true; }
  endTurn(key: RealtimeTurnKey): void {
    if (!this.isCurrent(key) || !this.current!.generated || this.outputBytes !== 0) throw new Error('Turn is not complete');
    this.current!.abort.abort();
    this.current = undefined;
  }
  interrupt(): Promise<void> {
    if (this.cancelling) return this.cancelling;
    const turn = this.current;
    if (!turn || turn.cancelled) return Promise.resolve();
    turn.cancelled = true; turn.abort.abort();
    const items = turn.items;
    this.output.length = 0; this.outputBytes = 0;
    const key = { turnId: turn.turnId, revision: turn.revision };
    const epoch = this.sessionEpoch;
    const work = (async () => {
      let failed = false;
      try { await this.backend.cancel(key); } catch { failed = true; }
      for (const itemId of items) {
        try { await this.backend.truncate(key, itemId, turn.consumed.get(itemId) ?? 0); }
        catch { failed = true; }
      }
      if (failed || this.sessionEpoch !== epoch) {
        if (this.connected) this.disconnected();
        throw new Error('Cancellation or truncation failed; reconnect required');
      }
      if (this.current === turn) this.current = undefined;
    })();
    this.cancelling = work.finally(() => { this.cancelling = undefined; });
    return this.cancelling;
  }
  async invokeTool(key: RealtimeTurnKey, name: string, args: Record<string, unknown>): Promise<unknown> {
    if (!this.isCurrent(key) || !this.tools || !/^[a-zA-Z0-9_-]{1,100}$/.test(name)) return undefined;
    const encoded = JSON.stringify(args);
    if (!encoded || encoded.length > this.bounds.maxToolArgsChars) throw new Error('Invalid tool arguments');
    const snapshot: unknown = JSON.parse(encoded);
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) throw new Error('Invalid tool arguments');
    const action = snapshot as Record<string, unknown>;
    const result = await ConfirmationService.getInstance().requestConfirmation({
      operation: `Execute tool: ${name}`, filename: name, toolName: name, toolArgs: action,
      approvalKey: `realtime-tool:${name}`,
    }, 'tool');
    if (!result.confirmed || !this.isCurrent(key)) return undefined;
    try {
      const value = await this.tools.execute(name, action, this.current!.abort.signal);
      return this.isCurrent(key) ? value : undefined;
    } catch (error) {
      if (!this.isCurrent(key)) return undefined;
      throw error;
    }
  }
}
