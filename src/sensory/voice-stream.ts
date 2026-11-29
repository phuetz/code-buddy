/**
 * Streaming voice pipeline — speak from the FIRST sentence instead of blocking on the
 * whole reply.
 *
 * The classic voice loop is fully serial: `LLM(all) → Piper(all) → play(all)`. The
 * time-to-first-audio is therefore the WHOLE generation plus the WHOLE synthesis. This
 * module turns it into a three-stage pipeline:
 *
 *   producer  : consume the LLM token deltas, cut them into sentences as they arrive
 *   synth     : synthesize each ready sentence to a WAV (runs AHEAD of playback)
 *   play      : play the WAVs strictly in order, under a single half-duplex guard
 *
 * so playback of sentence 1 starts while the LLM is still streaming sentence 2+ and
 * Piper is synthesizing ahead. Time-to-first-audio collapses to `LLM(s1) + Piper(s1)`.
 *
 * Correctness of the per-sentence sanitize is the load-bearing subtlety: a leaked model
 * control token (`<think>…</think>`, `<|im_start|>`, `[INST]…`) can straddle two deltas.
 * `SentenceAssembler` never commits a sentence across an unterminated marker (see
 * `safeCommitLength`), so `prepareSpeech` always sees a complete artifact and strips it —
 * the speaker never plays half a `<think>` block.
 *
 * Everything I/O is INJECTABLE (synth / play / guard / unlink) so the pipeline is
 * deterministically testable with no model, no Piper, no audio device. Never-throws: a
 * synthesis failure of one sentence is skipped, while a native Pocket stream failure
 * switches the already-generated text to the WAV fallback without rerunning the LLM. A
 * source-stream error ends the pipeline. No `Date.now()` / `Math.random()` here — the
 * ordering is a FIFO, not a clock.
 *
 * @module sensory/voice-stream
 */

import { logger } from '../utils/logger.js';
import { prepareSpeech } from './speech-sanitizer.js';
import { withSpeakingGuard } from './voice-activity.js';
import type { SynthFn, PlayFn, StreamSpeakFn } from './voice-loop.js';
import type { TwoSpeedTtsRouteHint } from '../voice/two-speed-voice.js';

/**
 * After the first low-latency fragment, preserve longer natural French
 * sentences while still bounding punctuation-less model output.
 */
export const DEFAULT_SENTENCE_CAP = 160;
/** Keep the first fragment bounded exactly as before so first-audio latency does not regress. */
export const FIRST_SENTENCE_CAP = 96;
/** Avoid tiny, choppy fragments such as "Oui," when cutting on soft punctuation. */
const MIN_CLAUSE_CHARS = 24;

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

// ---------------------------------------------------------------------------
// Sentence assembly (pure, unit-testable)
// ---------------------------------------------------------------------------

/**
 * Paired block markers whose OPEN token without its CLOSE means "an artifact is still
 * being streamed" — everything from the open onward must be held until the close arrives,
 * so a sentence is never committed mid-block.
 */
const BLOCK_PAIRS: ReadonlyArray<readonly [open: string, close: string]> = [
  ['<think>', '</think>'],
  ['<reasoning>', '</reasoning>'],
  ['<<SYS>>', '<</SYS>>'],
  ['[INST]', '[/INST]'],
];

/** Marker tokens whose PARTIAL prefix at the buffer tail must be held (it may still grow). */
const MARKER_TOKENS: readonly string[] = [
  '<think>',
  '</think>',
  '<reasoning>',
  '</reasoning>',
  '<<SYS>>',
  '<</SYS>>',
  '[INST]',
  '[/INST]',
];

/**
 * Longest prefix of `buffer` that is SAFE to sanitize and emit — i.e. that cannot contain
 * a leaked-token artifact which a later delta would complete. Holds back:
 *   1. any unclosed paired block (`<think>…` with no `</think>` yet) from its opening token;
 *   2. an unterminated ChatML/control token at the tail (`<|…` with no `|>`, full-width GLM5);
 *   3. a trailing fragment that is a prefix of a known marker (`<thi`, `[/IN`, a lone `<`).
 * On a full flush the caller passes the whole buffer to `prepareSpeech`, which strips any
 * still-unterminated block by itself, so nothing leaks at end-of-stream either.
 */
export function safeCommitLength(buffer: string): number {
  let limit = buffer.length;

  // 1) Unclosed paired block → hold from the opening token.
  for (const [open, close] of BLOCK_PAIRS) {
    let searchFrom = 0;
    while (true) {
      const o = buffer.indexOf(open, searchFrom);
      if (o < 0) break;
      const c = buffer.indexOf(close, o + open.length);
      if (c < 0) {
        limit = Math.min(limit, o);
        break;
      }
      searchFrom = c + close.length;
    }
  }

  // 2) Unterminated ChatML/control token at the tail: `<|…` with no closing `|>`.
  const openPipe = buffer.lastIndexOf('<|');
  if (openPipe >= 0 && buffer.indexOf('|>', openPipe + 2) < 0) {
    limit = Math.min(limit, openPipe);
  }
  // 2b) Full-width GLM5 open `＜｜…` with no closing `｜＞`.
  const openFw = buffer.lastIndexOf('＜｜');
  if (openFw >= 0 && buffer.indexOf('｜＞', openFw + 2) < 0) {
    limit = Math.min(limit, openFw);
  }

  // 3) Trailing partial marker prefix — hold it back (it might complete on the next delta).
  for (const m of MARKER_TOKENS) {
    const maxK = Math.min(m.length - 1, buffer.length);
    for (let k = maxK; k >= 1; k--) {
      if (buffer.endsWith(m.slice(0, k))) {
        limit = Math.min(limit, buffer.length - k);
        break;
      }
    }
  }

  return Math.max(0, limit);
}

/** Holds only the unfinished provider sentence until its stop reason is known. */
export class SpokenReplyBuffer {
  private buffer = '';

  constructor(private completed = false) {}

  push(delta: string): string {
    this.buffer += delta;
    const safe = this.buffer.slice(0, safeCommitLength(this.buffer));
    const boundaries = /[.!?…]+[)\]}'"»”’]*(?:\s+[»”])*\s+/gu;
    let consumed = 0;
    for (const match of safe.matchAll(boundaries)) {
      const end = match.index + match[0].length;
      // A French closing quote can arrive in the next delta after "! ".
      if (!quoteAfter(safe.slice(0, end))) consumed = end;
    }
    if (!consumed) return '';
    const ready = this.buffer.slice(0, consumed);
    this.buffer = this.buffer.slice(consumed);
    this.completed = true;
    return ready;
  }

  finish(truncated: boolean): string {
    const tail = this.buffer;
    this.buffer = '';
    const terminal = !quoteAfter(tail) && /[.!?…]+[)\]}'"»”’]*(?:\s+[»”])*\s*$/u.test(tail);
    return truncated && this.completed && !terminal ? '' : tail;
  }
}

function quoteAfter(text: string, initial = ''): string {
  let quote = initial;
  for (const char of text) {
    if (quote) {
      if (char === quote) quote = '';
    } else if (char === '«') quote = '»';
    else if (char === '“') quote = '”';
    else if (char === '"') quote = '"';
  }
  return quote;
}

/** Terminator run (`.` `!` `?` `…`, repeated) plus any trailing closing quote/bracket. */
function findBoundary(
  working: string,
  from: number,
  flush: boolean,
  allowSoftBoundary: boolean,
  initialQuote = '',
): number {
  const re = /[.!?…]+[)\]"'”»’]*|[,;:–—]+[)\]"'”»’]*/g;
  re.lastIndex = from;
  let m: RegExpExecArray | null;
  while ((m = re.exec(working)) !== null) {
    const soft = /^[,;:–—]/.test(m[0]);
    if (soft && !allowSoftBoundary) continue;
    if (soft && quoteAfter(working.slice(from, m.index), initialQuote)) continue;
    if (soft && m.index + m[0].length - from < MIN_CLAUSE_CHARS) continue;
    const after = m.index + m[0].length;
    if (after >= working.length) {
      // Terminator at the very end: a real boundary only once we know whitespace/EOS follows.
      return flush ? after : -1;
    }
    const next = working[after];
    if (next !== undefined && /\s/.test(next)) return after;
    // Terminator not followed by whitespace (e.g. "3.14", "M.Dupont") — keep scanning.
  }
  return flush ? working.length : -1;
}

/** Pick a cut point for the safety cap — prefer the last whitespace in the window, else hard-cut. */
function chooseCut(working: string, from: number, cap: number): number {
  const hardEnd = from + cap;
  const minCut = from + Math.floor(cap / 2);
  for (let i = hardEnd - 1; i >= minCut; i--) {
    const ch = working[i];
    if (ch !== undefined && /\s/.test(ch)) return i;
  }
  return hardEnd;
}

/** Extract complete sentences from `working`, returning them and how much was consumed. */
function pull(
  working: string,
  cap: number,
  firstCap: number,
  emitted: number,
  flush: boolean,
  initialQuote = '',
): { sentences: string[]; consumed: number; quote: string } {
  const sentences: string[] = [];
  let pos = 0;
  let quote = initialQuote;
  const skipWs = (from: number): number => {
    let np = from;
    while (np < working.length) {
      const ch = working[np];
      if (ch !== undefined && /\s/.test(ch)) np++;
      else break;
    }
    return np;
  };
  while (pos < working.length) {
    const firstSegment = emitted + sentences.length === 0;
    const activeCap = firstSegment ? firstCap : cap;
    const b = findBoundary(working, pos, flush, firstSegment, quote);
    if (b >= 0 && b - pos <= activeCap) {
      const s = working.slice(pos, b).trim();
      if (s) sentences.push(s);
      quote = quoteAfter(working.slice(pos, b), quote);
      pos = skipWs(b);
      continue;
    }
    if (working.length - pos >= activeCap) {
      // Later segments keep natural sentences when they fit; at the cap prefer
      // an available clause boundary outside quotes over an arbitrary word gap.
      const soft = findBoundary(working, pos, false, true, quote);
      const cut = soft > pos && soft - pos <= activeCap
        ? soft
        : chooseCut(working, pos, activeCap);
      const s = working.slice(pos, cut).trim();
      if (s) sentences.push(s);
      quote = quoteAfter(working.slice(pos, cut), quote);
      pos = skipWs(cut);
      continue;
    }
    break;
  }
  return { sentences, consumed: pos, quote };
}

/**
 * Accumulates streamed token deltas and emits RAW sentences (pre-sanitize) as soon as a
 * sentence boundary — or the safety cap — is reached, never committing across an
 * unterminated leaked-token artifact. Stateful; feed it with `push()`, drain the tail with
 * `flush()` at end-of-stream.
 */
export class SentenceAssembler {
  private buffer = '';
  private emitted = 0;
  private quote = '';

  constructor(
    private readonly cap: number = DEFAULT_SENTENCE_CAP,
    private readonly firstCap: number = FIRST_SENTENCE_CAP,
  ) {}

  /** Feed one delta; returns zero or more RAW sentences ready to sanitize. */
  push(delta: string): string[] {
    if (!delta) return [];
    this.buffer += delta;
    const safeLen = safeCommitLength(this.buffer);
    if (safeLen <= 0) return [];
    const safe = this.buffer.slice(0, safeLen);
    const { sentences, consumed, quote } = pull(safe, this.cap, this.firstCap, this.emitted, false, this.quote);
    if (consumed > 0) this.buffer = this.buffer.slice(consumed);
    this.emitted += sentences.length;
    this.quote = quote;
    return sentences;
  }

  /** End-of-stream: emit whatever remains (sanitizer strips any dangling artifact). */
  flush(): string[] {
    const { sentences, consumed, quote } = pull(
      this.buffer,
      this.cap,
      this.firstCap,
      this.emitted,
      true,
      this.quote,
    );
    this.buffer = consumed >= this.buffer.length ? '' : this.buffer.slice(consumed);
    this.emitted += sentences.length;
    this.quote = quote;
    return sentences;
  }
}

// ---------------------------------------------------------------------------
// The pipeline
// ---------------------------------------------------------------------------

/** Minimal FIFO with async `shift()` that also wakes on `close()`. Single-threaded safe. */
class AsyncQueue<T> {
  private items: T[] = [];
  private closed = false;
  private waiters: Array<() => void> = [];

  push(item: T): void {
    this.items.push(item);
    this.wake();
  }

  close(): void {
    this.closed = true;
    this.wake();
  }

  /** Return the next item, or `null` once the queue is closed & empty or `stop()` is true. */
  async shift(stop: () => boolean): Promise<T | null> {
    while (true) {
      if (stop()) return null;
      const item = this.items.shift();
      if (item !== undefined) return item;
      if (this.closed) return null;
      await new Promise<void>((r) => this.waiters.push(r));
    }
  }

  /** Wait for the head item WITHOUT removing it (look-ahead), or `null` once closed/stopped. */
  async peek(stop: () => boolean): Promise<T | null> {
    while (true) {
      if (stop()) return null;
      const head = this.items[0];
      if (head !== undefined) return head;
      if (this.closed) return null;
      await new Promise<void>((r) => this.waiters.push(r));
    }
  }

  /** Wait until `depth` queued items are ready, the queue closes, or the timeout expires. */
  async waitForDepth(depth: number, timeoutMs: number, stop: () => boolean): Promise<void> {
    if (depth <= 0 || timeoutMs <= 0) return;
    const deadline = Date.now() + timeoutMs;
    while (this.items.length < depth && !this.closed && !stop()) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const index = this.waiters.indexOf(finish);
          if (index >= 0) this.waiters.splice(index, 1);
          resolve();
        };
        const timer = setTimeout(finish, remaining);
        this.waiters.push(finish);
      });
    }
  }

  /** Take everything left (for cleanup of unplayed items after an interrupt). */
  drainRemaining(): T[] {
    const rest = this.items;
    this.items = [];
    return rest;
  }

  /** Drop queued items immediately when an abort races a producer. */
  clear(): void {
    this.items = [];
  }

  private wake(): void {
    const w = this.waiters;
    this.waiters = [];
    for (const r of w) r();
  }
}

export interface StreamToSpeechParams {
  /** The token-delta stream (already started, e.g. `client.chatStream(...)`-backed). */
  stream: AsyncIterable<string>;
  /** Synthesize one sentence to a playable WAV path. */
  synth: SynthFn;
  /** Play one WAV (blocking until done); receives the barge-in signal. */
  play: PlayFn;
  /**
   * Optional native synth+play stream. Pocket TTS uses this to pipe its
   * chunked WAV response directly to the audio player instead of waiting for
   * a complete temporary file. When present, `synth`/`play` remain the safe
   * fallback but are not used by the fast path.
   */
  streamSpeak?: StreamSpeakFn;
  /** Assign one stable two-speed routing reason to each emitted text segment. */
  ttsRouteHint?: (text: string, segmentIndex: number) => TwoSpeedTtsRouteHint | undefined;
  /**
   * Route-aware audio prebuffer. A positive value switches to synthesized WAV buffering and
   * waits for a second ready segment (or this timeout) before the first playback.
   */
  audioPrebufferMs?: () => number;
  /** Barge-in / cancellation. Aborting empties the queues and kills the current play. */
  signal?: AbortSignal;
  /** Per-sentence sanitizer. Default: `prepareSpeech` (strips leaked tokens, foreign script). */
  sanitize?: (raw: string) => string | null;
  /** Safety cap for a punctuation-less run. Default: `DEFAULT_SENTENCE_CAP`. */
  cap?: number;
  /** Half-duplex guard wrapper. Default: `withSpeakingGuard`. */
  guard?: (play: () => Promise<void>) => Promise<void>;
  /** WAV cleanup. Default: best-effort `fs/promises` unlink. */
  unlink?: (path: string) => Promise<void>;
}

export interface StreamToSpeechResult {
  /** True once at least one sentence was actually synthesized AND played. */
  played: boolean;
  /** The spoken sentences joined back together (for `onSpoke` / logging). */
  spoken: string;
  /** True when the turn was interrupted mid-way. */
  aborted: boolean;
  /** One-based phrase number that was in flight when the turn was interrupted. */
  interruptedSentence?: number;
  /** Each sentence that was spoken, in order. */
  sentences: string[];
  /** Segments recovered through WAV synthesis after the native audio stream failed. */
  fallbackSegments?: number;
}

/**
 * Run the streaming voice pipeline to completion. Speaks sentence-by-sentence, in strict
 * order, with synthesis running ahead of playback. Interruptible and never-throws.
 *
 * Returns `{ played: false }` when nothing speakable came through (empty stream, stream
 * error before any audio, or every chunk sanitized away) so the caller can fall back to
 * the blocking path — and `{ aborted: true }` when a barge-in cut the turn.
 */
export async function streamToSpeech(params: StreamToSpeechParams): Promise<StreamToSpeechResult> {
  const sanitize = params.sanitize ?? prepareSpeech;
  const cap = params.cap ?? DEFAULT_SENTENCE_CAP;
  const guard = params.guard ?? withSpeakingGuard;
  const unlink =
    params.unlink ??
    (async (p: string): Promise<void> => {
      try {
        const { unlink: rm } = await import('fs/promises');
        await rm(p);
      } catch {
        /* throwaway output — leave it if cleanup fails */
      }
    });
  const signal = params.signal;
  const stop = (): boolean => !!signal?.aborted;

  const sentenceQ = new AsyncQueue<string>();
  const wavQ = new AsyncQueue<{ text: string; wav: string }>();
  const spoken: string[] = [];
  // A cap split is still the same sentence. Only a heard punctuation boundary
  // deserves the configured inter-sentence breath (native, WAV and fallback).
  const needsSentenceGap = (): boolean => /[.!?…,;:–—][)\]"'”»’]*\s*$/u.test(spoken.at(-1) ?? '');
  let played = false;
  let fallbackSegments = 0;
  let turnNormalizationFactor: number | undefined;

  // On barge-in, wake every parked worker so they re-check `stop()` and unwind.
  const onAbort = (): void => {
    sentenceQ.close();
    wavQ.close();
    sentenceQ.clear();
    wavQ.clear();
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  // Stage 1 — read the LLM stream, cut it into sentences, sanitize each, enqueue.
  const producer = (async (): Promise<void> => {
    const assembler = new SentenceAssembler(cap);
    const enqueue = (raw: string): void => {
      if (stop()) return;
      const clean = sanitize(raw);
      if (clean) sentenceQ.push(clean);
    };
    try {
      for await (const delta of params.stream) {
        if (stop()) break;
        if (typeof delta === 'string' && delta.length > 0) {
          for (const raw of assembler.push(delta)) enqueue(raw);
        }
      }
      if (!stop()) {
        for (const raw of assembler.flush()) enqueue(raw);
      }
    } catch (err) {
      logger.warn(`[voice] stream pipeline read error: ${errMsg(err)}`);
    } finally {
      sentenceQ.close();
    }
  })();

  // Wait for the first complete text segment before choosing the audio path. By this point the
  // reply stream has resolved its provider route, so cloud-only anti-jitter can be selected
  // without penalising loopback models.
  const firstSentence = await sentenceQ.shift(stop);
  let audioPrebufferMs = 0;
  try {
    audioPrebufferMs = Math.max(0, params.audioPrebufferMs?.() ?? 0);
  } catch (error) {
    logger.warn(`[voice] audio prebuffer configuration ignored: ${errMsg(error)}`);
  }

  // Native audio-streaming path — Pocket emits PCM while it is still
  // synthesizing, so one worker consumes text segments and pipes each response
  // straight to the player. The server is single-request/thread oriented; keep
  // strict order and avoid synthesizing a later segment concurrently.
  if (params.streamSpeak && audioPrebufferMs <= 0) {
    const speakWorker = (async (): Promise<void> => {
      if (firstSentence === null) return;
      await guard(async () => {
        let text: string | null = firstSentence;
        let nativeStreamHealthy = true;
        let segmentIndex = 0;
        while (true) {
          if (text === null) break;
          const ttsRouteHint = params.ttsRouteHint?.(text, segmentIndex);
          let didPlay = false;
          if (nativeStreamHealthy) {
            // Look-ahead: while this sentence streams and plays, open the next one's
            // stream (engines exposing `prefetch` only — ElevenLabs; Pocket is
            // single-request), so the inter-sentence gap is the 280 ms breath and
            // not a full TTS round trip. Fire-and-forget, never throws.
            const prefetch = params.streamSpeak!.prefetch;
            if (prefetch) {
              const current = text;
              void sentenceQ.peek(stop).then((next) => {
                if (next !== null && next !== current && !stop() && nativeStreamHealthy) {
                  prefetch(next, signal ? { signal } : {});
                }
              }).catch(() => undefined);
            }
            try {
              didPlay = await params.streamSpeak!(text, {
                ...(signal ? { signal } : {}),
                ...(turnNormalizationFactor !== undefined
                  ? { ttsNormalizationFactor: turnNormalizationFactor }
                  : {}),
                ...(needsSentenceGap() ? { prependInterSentenceSilence: true } : {}),
                ...(ttsRouteHint ? { ttsRouteHint } : {}),
                onTtsNormalizationFactor: (factor) => {
                  if (turnNormalizationFactor === undefined) turnNormalizationFactor = factor;
                },
              });
              if (!didPlay) {
                nativeStreamHealthy = false;
                logger.info(
                  '[voice] native audio stream unavailable — switching this turn to WAV fallback'
                );
              }
            } catch (err) {
              nativeStreamHealthy = false;
              logger.warn(
                `[voice] native audio stream failed — switching this turn to WAV fallback: ${errMsg(err)}`
              );
            }
          }

          // Do not throw away text that the LLM already produced, and do not make the
          // caller regenerate the whole answer through its blocking path. Once Pocket's
          // native pipe fails, use the regular synth/player pair for this and all remaining
          // segments. Staying on the fallback avoids repeating the same failed startup for
          // every sentence in the turn.
          if (!didPlay && !stop()) {
            let wav = '';
            try {
              wav = await params.synth(text, {
                signal,
                ...(ttsRouteHint ? { ttsRouteHint } : {}),
                ...(turnNormalizationFactor !== undefined
                  ? { ttsNormalizationFactor: turnNormalizationFactor }
                  : {}),
              });
              if (wav && !stop()) {
                await params.play(wav, {
                  ...(signal ? { signal } : {}),
                  ...(needsSentenceGap() ? { prependInterSentenceSilence: true } : {}),
                  alreadyNormalized: true,
                });
                didPlay = !stop();
                if (didPlay) fallbackSegments += 1;
              }
            } catch (err) {
              logger.warn(`[voice] native-stream WAV fallback failed: ${errMsg(err)}`);
            } finally {
              if (wav) {
                try {
                  await unlink(wav);
                } catch (err) {
                  logger.debug(`[voice] native-stream WAV cleanup failed: ${errMsg(err)}`);
                }
              }
            }
          }

          if (didPlay && !stop()) {
            played = true;
            spoken.push(text);
          }
          if (stop()) break;
          segmentIndex += 1;
          text = await sentenceQ.shift(stop);
        }
      });
    })();

    await Promise.all([producer, speakWorker]);
    return {
      played,
      spoken: spoken.join(' '),
      aborted: stop(),
      ...(stop() ? { interruptedSentence: Math.max(1, spoken.length + 1) } : {}),
      sentences: [...spoken],
      ...(fallbackSegments > 0 ? { fallbackSegments } : {}),
    };
  }

  // Stage 2 — synthesize each ready sentence to a WAV, AHEAD of playback (buffered in wavQ).
  const synthWorker = (async (): Promise<void> => {
    try {
      let text: string | null = firstSentence;
      let segmentIndex = 0;
      while (true) {
        if (text === null) break;
        let wav = '';
        try {
          const ttsRouteHint = params.ttsRouteHint?.(text, segmentIndex);
          wav = await params.synth(text, {
            signal,
            ...(ttsRouteHint ? { ttsRouteHint } : {}),
          });
        } catch (err) {
          logger.warn(`[voice] stream synth failed (skipping sentence): ${errMsg(err)}`);
        }
        if (stop()) {
          if (wav) await unlink(wav);
          break;
        }
        if (wav) wavQ.push({ text, wav });
        segmentIndex += 1;
        text = await sentenceQ.shift(stop);
      }
    } finally {
      wavQ.close();
    }
  })();

  // Stage 3 — play the WAVs strictly in order, under ONE half-duplex guard for the whole
  // utterance (so the ear stays muted across sentences and no other spoken output interleaves).
  const playWorker = (async (): Promise<void> => {
    const first = await wavQ.shift(stop);
    if (!first) return; // nothing to play → never raise the guard (no spurious echo tail)
    if (audioPrebufferMs > 0) {
      // `first` is already removed, so depth 1 means a second segment is synthesized and ready.
      // A one-sentence answer or stalled provider releases on queue close / timeout.
      await wavQ.waitForDepth(1, audioPrebufferMs, stop);
    }
    await guard(async () => {
      let item: { text: string; wav: string } | null = first;
      while (item) {
        if (stop()) {
          await unlink(item.wav);
          break;
        }
        let segmentPlayed = true;
        try {
          segmentPlayed = (await params.play(item.wav, {
            ...(signal ? { signal } : {}),
            ...(needsSentenceGap() ? { prependInterSentenceSilence: true } : {}),
            alreadyNormalized: true,
          })) !== false;
        } catch (err) {
          segmentPlayed = false;
          logger.warn(`[voice] stream play failed: ${errMsg(err)}`);
        }
        await unlink(item.wav);
        if (stop()) break;
        // A segment the player failed on was never heard: it is neither
        // "played" nor part of what the robot said.
        if (segmentPlayed) {
          played = true;
          spoken.push(item.text);
        }
        item = await wavQ.shift(stop);
      }
    });
  })();

  await Promise.all([producer, synthWorker, playWorker]);

  // Clean up any synthesized-but-unplayed WAVs left by an interrupt.
  for (const { wav } of wavQ.drainRemaining()) {
    await unlink(wav);
  }

  return {
    played,
    spoken: spoken.join(' '),
    aborted: stop(),
    ...(stop() ? { interruptedSentence: Math.max(1, spoken.length + 1) } : {}),
    sentences: [...spoken],
  };
}
