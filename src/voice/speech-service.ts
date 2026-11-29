import { prepareSpeech } from '../sensory/speech-sanitizer.js';
/** Opt-in speech contract. Synthesis completes before consumers may play any audio. */
import { copyFile, mkdir, mkdtemp, readFile, link, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { logger } from '../utils/logger.js';
import { createSpeechAdapters, runSpeechCommand } from './speech-adapters.js';
import { sttEnginePlan, ttsEnginePlan } from './speech-availability.js';

export type SttEngine = 'faster-whisper' | 'parakeet';
export type TtsEngine = 'piper' | 'pocket' | 'voicebox';
export type SpeechEngine = SttEngine | TtsEngine;
export type SpeechErrorCode = 'INVALID_REQUEST' | 'ALL_ENGINES_FAILED' | 'DEADLINE_EXCEEDED' | 'CANCELLED' | 'OUTPUT_FAILED';
export interface SpeechAttempt { engine: SpeechEngine; status: 'ok' | 'failed'; elapsedMs: number; cause?: string }
export interface SpeechSelection { engine: SpeechEngine; requested: string; attempts: SpeechAttempt[]; elapsedMs: number }
export class SpeechError extends Error {
  constructor(public readonly code: SpeechErrorCode, public readonly operation: 'stt' | 'tts', public readonly attempts: SpeechAttempt[] = []) {
    super(`${operation}: ${code}${attempts.length ? ` (${attempts.map(a => `${a.engine}:${a.status}`).join(', ')})` : ''}`);
    this.name = 'SpeechError';
  }
}
export interface SpeechSegment { startSeconds: number; endSeconds: number; text: string }
export interface SpeechTranscript { text: string; segments: SpeechSegment[]; language?: string }
export interface SpeechOptions {
  engine?: string; timeoutMs?: number; signal?: AbortSignal; voice?: string; language?: string; model?: string;
}
export interface SpeechContext extends SpeechOptions { signal: AbortSignal; remainingMs: () => number }
export interface SpeechAdapters {
  stt: Record<SttEngine, (file: string, context: SpeechContext) => Promise<SpeechTranscript>>;
  tts: Record<TtsEngine, (text: string, context: SpeechContext) => Promise<Buffer>>;
  prepare?: (engine: SttEngine, context: SpeechContext) => Promise<void>;
  close?: () => void;
}
export function speechContractEnabled(): boolean { return process.env.CODEBUDDY_VOICE_CONTRACT === 'true'; }
function budget(value: number | string | undefined, fallback: number): number {
  const n = Number(value); return Number.isFinite(n) && n > 0 && n <= 2_147_483_647 ? n : fallback;
}
/** One monotonic clock covers queueing, cold start, all engines, and file encoding. */
async function bounded<T>(operation: 'stt' | 'tts', options: SpeechOptions, attempts: SpeechAttempt[], work: (ctx: SpeechContext) => Promise<T>): Promise<T> {
  const duration = budget(options.timeoutMs, budget(process.env[operation === 'stt' ? 'CODEBUDDY_SPEECH_STT_BUDGET_MS' : 'CODEBUDDY_SPEECH_TTS_BUDGET_MS'], operation === 'stt' ? 15_000 : 10_000));
  const end = performance.now() + duration;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let fail: (reason: SpeechError) => void = () => {};
  const cancelled = new Promise<never>((_, reject) => { fail = reject; });
  const stop = (code: 'CANCELLED' | 'DEADLINE_EXCEEDED') => {
    const error = new SpeechError(code, operation, attempts);
    controller.abort(error); fail(error);
  };
  const onAbort = () => stop('CANCELLED');
  options.signal?.addEventListener('abort', onAbort, { once: true });
  timer = setTimeout(() => stop('DEADLINE_EXCEEDED'), duration);
  try {
    if (options.signal?.aborted) stop('CANCELLED');
    return await Promise.race([cancelled, Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return work({ ...options, signal: controller.signal, remainingMs: () => Math.max(0, end - performance.now()) });
    })]);
  } catch (error) {
    if (error instanceof SpeechError) logger.warn(`[speech-contract] ${JSON.stringify({ operation, code: error.code, attempts: attempts.map(({ cause: _cause, ...a }) => a) })}`);
    throw error;
  } finally {
    clearTimeout(timer); options.signal?.removeEventListener('abort', onAbort);
  }
}
export class SpeechService {
  constructor(private readonly adapters: SpeechAdapters = createSpeechAdapters(), private readonly publish: (selection: SpeechSelection & { operation: 'stt' | 'tts' }) => void = selection => logger.info(`[speech-contract] ${JSON.stringify(selection)}`)) {}
  private async select<T extends object>(operation: 'stt' | 'tts', requested: string, plan: SpeechEngine[], ctx: SpeechContext, attempts: SpeechAttempt[], invoke: (engine: SpeechEngine) => Promise<T>): Promise<T & SpeechSelection> {
    const start = performance.now();
    for (const engine of plan) {
      ctx.signal.throwIfAborted();
      if (ctx.remainingMs() <= 0) throw new SpeechError('DEADLINE_EXCEEDED', operation, attempts);
      const tick = performance.now();
      try {
        const value = await invoke(engine);
        ctx.signal.throwIfAborted();
        if (ctx.remainingMs() <= 0) throw new SpeechError('DEADLINE_EXCEEDED', operation, attempts);
        attempts.push({ engine, status: 'ok', elapsedMs: Math.round(performance.now() - tick) });
        const selection = { operation, requested, engine, attempts, elapsedMs: Math.round(performance.now() - start) };
        // Transcript/text, voice paths and provider stderr never enter telemetry.
        this.publish({ ...selection, attempts: attempts.map(({ cause: _cause, ...a }) => a) });
        return { ...value, ...selection };
      } catch (error) {
        if (ctx.signal.aborted) throw ctx.signal.reason;
        if (error instanceof SpeechError && error.code === 'DEADLINE_EXCEEDED') throw error;
        attempts.push({ engine, status: 'failed', elapsedMs: Math.round(performance.now() - tick), cause: error instanceof Error ? error.message : String(error) });
      }
    }
    throw new SpeechError('ALL_ENGINES_FAILED', operation, attempts);
  }
  async transcribe(file: string, options: SpeechOptions = {}): Promise<SpeechTranscript & SpeechSelection> {
    const requested = options.engine ?? process.env.CODEBUDDY_SPEECH_ENGINE ?? 'faster-whisper';
    const engine = requested === 'auto' ? 'faster-whisper' : requested;
    if (engine !== 'faster-whisper' && engine !== 'parakeet') throw new SpeechError('INVALID_REQUEST', 'stt');
    const attempts: SpeechAttempt[] = [];
    return bounded('stt', options, attempts, ctx => this.select('stt', requested, sttEnginePlan(engine), ctx, attempts, selected => this.adapters.stt[selected as SttEngine](file, ctx)));
  }
  private synthesizeWithin(text: string, ctx: SpeechContext, attempts: SpeechAttempt[]): Promise<{ audio: Buffer } & SpeechSelection> {
    text = prepareSpeech(text) ?? '';
    const requested = ctx.engine ?? process.env.CODEBUDDY_TTS_ENGINE ?? 'pocket';
    const plan = ttsEnginePlan(requested);
    if (!text.trim() || !plan.length) throw new SpeechError('INVALID_REQUEST', 'tts');
    return this.select('tts', requested, plan, ctx, attempts, async engine => ({ audio: await this.adapters.tts[engine as TtsEngine](text, ctx) }));
  }
  async synthesize(text: string, options: SpeechOptions = {}): Promise<{ audio: Buffer } & SpeechSelection> {
    const attempts: SpeechAttempt[] = [];
    return bounded('tts', options, attempts, ctx => this.synthesizeWithin(text, ctx, attempts));
  }
  async renderFile(text: string, options: SpeechFileOptions = {}): Promise<SpeechFileResult> {
    const attempts: SpeechAttempt[] = [];
    const startedAt = performance.now();
    return bounded('tts', options, attempts, async ctx => {
      // File synthesis and encoding belong to this boundary: no nested timer,
      // cancellation reclassification or second list of completed attempts.
      const result = await this.synthesizeWithin(text, ctx, attempts);
      return writeSpeechFile(result, options, ctx, startedAt);
    });
  }
  async prepare(options: SpeechOptions = {}): Promise<void> {
    const requested = options.engine ?? process.env.CODEBUDDY_SPEECH_ENGINE ?? 'faster-whisper';
    const engine = requested === 'auto' ? 'faster-whisper' : requested;
    if (engine !== 'faster-whisper' && engine !== 'parakeet') throw new SpeechError('INVALID_REQUEST', 'stt');
    const attempts: SpeechAttempt[] = [];
    await bounded('stt', options, attempts, ctx => this.select('stt', requested, sttEnginePlan(engine), ctx, attempts, async selected => {
      await this.adapters.prepare?.(selected as SttEngine, ctx); return {};
    }));
  }
  close(): void { this.adapters.close?.(); }
}
let service: SpeechService | undefined;
export function getSpeechService(): SpeechService { return service ??= new SpeechService(); }
export interface SpeechFileOptions extends SpeechOptions { outputPath?: string; format?: 'wav' | 'ogg' | 'mp3' | 'aiff'; ffmpeg?: string }
export interface SpeechFileResult extends SpeechSelection { outputPath: string; sizeBytes: number }
/** No playback, no streaming, no retry after handing a complete file to a consumer. */
export function renderSpeechFile(text: string, options: SpeechFileOptions = {}): Promise<SpeechFileResult> {
  return getSpeechService().renderFile(text, options);
}
async function writeSpeechFile(result: { audio: Buffer } & SpeechSelection, options: SpeechFileOptions, ctx: SpeechContext, startedAt: number): Promise<SpeechFileResult> {
  ctx.signal.throwIfAborted();
  const dir = await mkdtemp(join(tmpdir(), 'cb-speech-'));
  const format = options.format ?? 'wav';
  const target = options.outputPath ? resolve(options.outputPath) : join(tmpdir(), `cb-speech-${randomUUID()}.${format}`);
  const partial = join(dirname(target), `.${randomUUID()}.partial`);
  try {
    const source = join(dir, 'audio.wav');
    await writeFile(source, result.audio, { mode: 0o600 });
    let converted = source;
    if (format !== 'wav') {
      converted = join(dir, `audio.${format}`);
      await runSpeechCommand(options.ffmpeg ?? process.env.CODEBUDDY_FFMPEG_BIN ?? 'ffmpeg', ['-nostdin', '-v', 'error', '-y', '-i', source, ...(format === 'ogg' ? ['-c:a', 'libopus'] : []), converted], ctx);
    }
    const data = await readFile(converted);
    ctx.signal.throwIfAborted();
    await mkdir(dirname(target), { recursive: true });
    await copyFile(converted, partial);
    ctx.signal.throwIfAborted();
    await link(partial, target); // atomic publication, refusing to overwrite an existing output
    if (ctx.signal.aborted) { await rm(target, { force: true }); ctx.signal.throwIfAborted(); }
    const { audio: _audio, ...selection } = result;
    return { ...selection, elapsedMs: Math.round(performance.now() - startedAt), outputPath: target, sizeBytes: data.length };
  } catch (_error) {
    if (ctx.signal.aborted) throw ctx.signal.reason;
    throw new SpeechError('OUTPUT_FAILED', 'tts', result.attempts);
  } finally { await rm(partial, { force: true }); await rm(dir, { recursive: true, force: true }); }
}
