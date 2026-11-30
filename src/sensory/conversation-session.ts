/** One resident conversation, independent of UI, tools and autonomous initiatives. */
import { ConversationCaptureDetector, QuietDetector, type ConversationCapture } from './conversation-detectors.js';
import { isSpeaking, reserveConversationMouth, withSpeakingGuard } from './voice-activity.js';

export const CONVERSATION_READY = 'Je suis prête.';
export const CONVERSATION_REPAIR = 'Je reformule. Peux-tu me le redire ?';
export interface ConversationDependencies {
  prepare(signal: AbortSignal): Promise<void>;
  transcribe(pcm: Buffer, signal: AbortSignal): Promise<string>;
  think(text: string, signal: AbortSignal): Promise<string>;
  synthesize(text: string, signal: AbortSignal): Promise<string>;
  play(wav: string, signal: AbortSignal): Promise<void>;
  remove(wav: string): Promise<void>;
  trace(event: string, data?: Record<string, unknown>): void;
  now?: () => number;
}
export class ConversationSession {
  private readonly abort = new AbortController();
  private readonly mouth = reserveConversationMouth();
  private readonly now: () => number;
  private detector = new ConversationCaptureDetector();
  private quiet?: QuietDetector;
  private lastFrame = -Infinity;
  private pending: ConversationCapture[] = [];
  private running?: Promise<void>;
  private ready = false;
  private stopped = false;
  private playing = false;
  private turn = 0;
  private quietWait?: { resolve: () => void; reject: (error: Error) => void };
  constructor(private readonly deps: ConversationDependencies) { this.now = deps.now ?? Date.now; }
  async start(): Promise<void> {
    let probe: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const configured = Number(process.env.CODEBUDDY_CONVERSATION_READY_TIMEOUT_MS);
    const budget = Number.isFinite(configured) && configured > 0 ? configured : 120_000;
    try {
      probe = await Promise.race([
        (async () => {
          await this.deps.prepare(this.abort.signal);
          const rendered = await this.deps.synthesize(CONVERSATION_READY, this.abort.signal);
          if (this.stopped) await this.deps.remove(rendered);
          return rendered;
        })(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => { this.stop(); reject(new Error(`Conversation startup deadline exceeded (${budget}ms)`)); }, budget);
        }),
      ]);
      if (this.stopped) return;
      this.ready = true;
      this.deps.trace('ready');
      this.running = this.announce(probe).finally(() => { this.running = undefined; this.drain(); });
      probe = undefined;
    } catch (error) {
      this.deps.trace('unavailable', { error: String(error) });
      this.stop(); throw error;
    } finally { clearTimeout(timer); if (probe) await this.deps.remove(probe); }
  }
  private async announce(wav: string): Promise<void> {
    try { await this.output(wav); }
    catch (error) { if (!this.stopped) this.deps.trace('output-error', { error: String(error) }); }
    finally { await this.deps.remove(wav); }
  }
  feed(block: Buffer): void {
    if (this.stopped) return;
    this.lastFrame = this.now();
    // Speech heard while the engines load is not a turn: no backlog, no overflow.
    if (!this.ready) return;
    // Continuous capture stays open. Without verified AEC, own playback and its tail
    // cannot be treated as another user turn (automatic interruption is a later stage).
    if (this.playing || isSpeaking()) {
      this.detector.reset(); if (this.quiet) this.quiet.quiet = 0; return;
    }
    const capture = this.detector.advance(block);
    if (this.detector.noise !== undefined) this.quiet ??= new QuietDetector(this.detector.noise);
    const calm = this.quiet?.advance(block);
    if (calm && !this.detector.inTurn) this.quietWait?.resolve();
    if (capture) {
      if (capture.reason === 'duration') {
        this.deps.trace('duration-limit');
        this.pending.push({ ...capture, pcm: Buffer.alloc(0) });
      } else this.pending.push(capture);
      if (this.pending.length > 4) { this.deps.trace('overflow'); this.stop(); return; }
      this.drain();
    }
  }
  private drain(): void {
    if (!this.ready || this.running || this.stopped || !this.pending.length) return;
    this.running = this.process(this.pending.shift()!).finally(() => { this.running = undefined; this.drain(); });
  }
  private async process(capture: ConversationCapture): Promise<void> {
    const started = this.now(); const turn = ++this.turn;
    let wav: string | undefined;
    try {
      let text = ''; let reply = CONVERSATION_REPAIR;
      const sttAt = this.now();
      if (capture.pcm.length) text = await this.deps.transcribe(capture.pcm, this.abort.signal);
      const sttMs = this.now() - sttAt;
      if (text) reply = await this.deps.think(text, this.abort.signal);
      if (!reply.trim()) reply = CONVERSATION_REPAIR;
      wav = await this.deps.synthesize(reply, this.abort.signal);
      const preparedMs = this.now() - started;
      const outputAtMs = await this.output(wav);
      this.deps.trace('turn', { turn, sttMs, preparedMs, outputAtMs, totalMs: this.now() - started,
        inputBytes: capture.pcm.length, start: capture.start, end: capture.end,
        ...(process.env.CODEBUDDY_SPEECH_LOG_TRANSCRIPTS === 'true' ? { text, reply } : {}) });
    } catch (error) {
      if (!this.stopped) {
        this.deps.trace('turn-error', { turn, error: String(error) });
        // One bounded repair, never the old "je n'ai pas compris" cascade.
        let repair: string | undefined;
        try {
          repair = await this.deps.synthesize(CONVERSATION_REPAIR, this.abort.signal);
          await this.output(repair);
        } catch (e) { this.deps.trace('repair-error', { error: String(e) }); }
        finally { if (repair) await this.deps.remove(repair); }
      }
    } finally { if (wav) await this.deps.remove(wav); }
  }
  private waitForQuiet(): Promise<void> {
    if (this.stopped) return Promise.reject(new Error('Conversation stopped'));
    if (!this.detector.inTurn && this.quiet && this.quiet.quiet >= this.quiet.needed && this.now() - this.lastFrame < 300) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.quietWait = undefined; reject(new Error('No verified quiet within 120s')); }, 120_000);
      this.quietWait = {
        resolve: () => { clearTimeout(timer); this.quietWait = undefined; resolve(); },
        reject: error => { clearTimeout(timer); this.quietWait = undefined; reject(error); },
      };
    });
  }
  private async output(wav: string): Promise<number> {
    let outputAtMs = 0;
    // Recheck at the actual mouth acquisition, after synthesis and queue waits.
    await withSpeakingGuard(async () => {
      if (this.stopped) return;
      this.playing = true; outputAtMs = this.now();
      try { await this.deps.play(wav, this.abort.signal); }
      finally { this.playing = false; this.detector.reset(); if (this.quiet) this.quiet.quiet = 0; }
    }, this.mouth.owner, () => this.waitForQuiet());
    return outputAtMs;
  }
  stop(): void {
    if (this.stopped) return;
    this.stopped = true; this.ready = false; this.pending = [];
    this.abort.abort(); this.quietWait?.reject(new Error('Conversation stopped'));
    this.mouth.release(); this.deps.trace('stopped');
  }
}
