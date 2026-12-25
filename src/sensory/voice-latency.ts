/** Opt-in, text-free monotonic observations. A player invocation is never proof of sound. */
import { AsyncLocalStorage } from 'node:async_hooks';
import { constants, closeSync, fchmodSync, fstatSync, linkSync, lstatSync, mkdtempSync,
  openSync, rmdirSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { performance } from 'node:perf_hooks';

export type VoiceLatencyPhase =
  | 'human_start' | 'human_during_playback' | 'last_phoneme_reference'
  | 'capture_endpoint' | 'stt_final' | 'stt_disposition' | 'turn_released'
  | 'capture_final' | 'stt_start' | 'text_ready' | 'reply_start' | 'reply_end'
  | 'llm_prompt_ready' | 'llm_generation_complete' | 'llm_review_complete'
  | 'tts_start' | 'tts_end'
  | 'tts_stream_start' | 'tts_stream_end'
  | 'listening_cue' | 'played_clock'
  | 'barge_candidate' | 'barge_cancel' | 'barge_confirm'
  | 'act_provider_first_delta' | 'act_direct' | 'act_summary_fallback'
  | 'llm_first_delta' | 'tts_segment_ready' | 'playback_requested'
  | 'playback_observed' | 'playback_end' | 'playback_stopped_observed'
  | 'pcm_consumed' | 'case_end';

export interface VoiceLatencyScope {
  caseId: string;
  pass: number;
  variant: 'before' | 'after' | 'lisa' | 'realtime';
  category: 'conversation' | 'act' | 'control';
}

export interface VoiceLatencyFields {
  turnId?: string;
  /** Explicit observation boundary; software loopback does not attest a physical DAC. */
  boundary?: 'software_loopback' | 'device';
  atMs?: number;
  ok?: boolean;
  isContent?: boolean;
  reason?: string;
  /** Capture-process durations, NOT timestamps on the Node monotonic clock. */
  captureMs?: number;
  endpointMs?: number;
  decodeMs?: number;
  turnDetectionMs?: number;
}

const scope = new AsyncLocalStorage<VoiceLatencyScope>();
const validId = (value: string | undefined): boolean =>
  value !== undefined && /^[a-zA-Z0-9_-]{1,100}$/.test(value);

export function withVoiceLatencyScope<T>(value: VoiceLatencyScope, fn: () => T): T {
  return scope.run(value, fn);
}

/** No file, clock or payload inspection when disabled. Failures never break the voice loop. */
export function traceVoiceLatency(
  phase: VoiceLatencyPhase,
  fields: VoiceLatencyFields = {},
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (env.CODEBUDDY_VOICE_LATENCY !== 'true') return;
  const file = env.CODEBUDDY_VOICE_LATENCY_JSONL;
  if (!file || !isAbsolute(file)) return;
  let fd: number | undefined;
  let temporaryDirectory: string | undefined;
  let temporaryFile: string | undefined;
  try {
    const current = scope.getStore();
    const atMs = fields.atMs ?? performance.now();
    if (!Number.isFinite(atMs) || atMs < 0) return;
    // Whitelist every field: never serialize a perception, transcript, path or error.
    const record = {
      version: 1, pid: process.pid, phase, atMs, wallTime: new Date().toISOString(),
      ...(env.CODEBUDDY_VOICE_HOST_BENCH === 'true' ? { monotonicNs: process.hrtime.bigint().toString() } : {}),
      ...(validId(current?.caseId) && current ? {
        caseId: current.caseId, pass: current.pass, variant: current.variant,
        category: current.category,
      } : {}),
      ...(validId(fields.turnId) ? { turnId: fields.turnId } : {}),
      ...(fields.boundary === 'software_loopback' || fields.boundary === 'device'
        ? { boundary: fields.boundary } : {}),
      ...(['empty', 'subtitle_hallucination', 'prompt_leakage', 'non_speech',
        'repetitive_noise', 'filler_noise', 'held', 'queued', 'accepted', 'own_playback_fragment']
        .includes(fields.reason ?? '') ? { reason: fields.reason } : {}),
      ...(typeof fields.ok === 'boolean' ? { ok: fields.ok } : {}),
      ...(typeof fields.isContent === 'boolean' ? { isContent: fields.isContent } : {}),
      ...Object.fromEntries(['captureMs', 'endpointMs', 'decodeMs', 'turnDetectionMs']
        .flatMap(key => {
          const value = fields[key as keyof VoiceLatencyFields];
          return typeof value === 'number' && Number.isFinite(value) && value >= 0
            ? [[key, value]] : [];
        })),
    };
    const before = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (before && !before.isFile()) return;
    const flags = constants.O_WRONLY | constants.O_APPEND
      | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    if (!before && process.platform === 'win32') {
      // Windows O_EXCL can follow a dangling link. Publish a staged
      // inode with a hard link: an occupied destination is never followed.
      temporaryDirectory = mkdtempSync(join(dirname(file), '.voice-latency-'));
      temporaryFile = join(temporaryDirectory, 'events.jsonl');
      fd = openSync(temporaryFile, flags | constants.O_CREAT | constants.O_EXCL, 0o600);
      linkSync(temporaryFile, file);
    } else {
      fd = openSync(file, flags | (before ? 0 : constants.O_CREAT | constants.O_EXCL), 0o600);
    }
    const stat = fstatSync(fd, { bigint: true });
    const after = lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.size >= 32n * 1024n * 1024n || !after.isFile()
      || stat.dev !== after.dev || stat.ino !== after.ino
      || (before && (stat.dev !== before.dev || stat.ino !== before.ino))) return;
    fchmodSync(fd, 0o600);
    writeSync(fd, `${JSON.stringify(record)}\n`);
  } catch {
    // Diagnostic sink unavailable: keep ordinary voice behavior.
  } finally {
    if (fd !== undefined) { try { closeSync(fd); } catch { /* diagnostic only */ } }
    if (temporaryFile) { try { unlinkSync(temporaryFile); } catch { /* only our staging file */ } }
    if (temporaryDirectory) { try { rmdirSync(temporaryDirectory); } catch { /* never recurse */ } }
  }
}

/** Receipt of a final from a different process. Never reconstruct cross-clock timestamps. */
export function traceVoiceCaptureFinal(
  turnId: string | undefined,
  payload: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (env.CODEBUDDY_VOICE_LATENCY !== 'true') return;
  traceVoiceLatency('capture_final', {
    turnId,
    captureMs: typeof payload.audioMs === 'number' ? payload.audioMs : undefined,
    endpointMs: typeof payload.endpointMs === 'number' ? payload.endpointMs : undefined,
    decodeMs: typeof payload.decodeMs === 'number' ? payload.decodeMs : undefined,
    turnDetectionMs: typeof payload.turnDetectionMs === 'number' ? payload.turnDetectionMs : undefined,
  }, env);
}
