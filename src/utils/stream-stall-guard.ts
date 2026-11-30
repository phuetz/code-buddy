/**
 * Stall guard for LLM streams.
 *
 * Some backends (observed repeatedly with the ChatGPT/Codex OAuth endpoint)
 * accept the connection and then never send a byte — the reader's
 * `for await` then hangs FOREVER, freezing agent turns and headless waves
 * for hours. This wrapper bounds the wait BETWEEN chunks: no activity for
 * `timeoutMs` → the underlying stream is closed and a clear LlmStallError is
 * thrown, so the turn fails fast and honestly instead of hanging.
 *
 * Tunable via CODEBUDDY_LLM_STALL_TIMEOUT_MS (default 120000; <=0 disables).
 */

import { isLocalLlmProvider } from '../config/headless-local-prompt.js';

export class LlmStallError extends Error {
  constructor(timeoutMs: number) {
    super(
      `LLM stream stalled: no data received for ${Math.round(timeoutMs / 1000)}s ` +
        `(backend accepted the request but stopped responding). ` +
        `Retry the turn; tune with CODEBUDDY_LLM_STALL_TIMEOUT_MS.`,
    );
    this.name = 'LlmStallError';
  }
}

const DEFAULT_STALL_TIMEOUT_MS = 120_000;
const DEFAULT_LOCAL_PROMPT_MS_PER_TOKEN = 200;
const DEFAULT_STALL_MAX_MS = 20 * 60 * 1000;

function parseEnvNumber(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** Resolve the configured inactivity budget (<=0 or NaN disables the guard). */
export function resolveStallTimeoutMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.CODEBUDDY_LLM_STALL_TIMEOUT_MS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_STALL_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_STALL_TIMEOUT_MS;
  return parsed;
}

/**
 * First-token budget for LOCAL runtimes only (Ollama / LM Studio / vLLM /
 * Lemonade, see `isLocalLlmProvider`): `max(120s, promptTokens × ms/token)`
 * capped at `CODEBUDDY_STALL_MAX_MS` (default 20 min). Cloud providers keep
 * the plain 120 s window. After the first token the regular 120 s
 * inactivity window applies.
 *
 * `CODEBUDDY_LOCAL_PROMPT_MS_PER_TOKEN` defaults to 200.
 */
export function resolveFirstTokenStallTimeoutMs(
  promptTokens: number,
  env: NodeJS.ProcessEnv = process.env,
  options?: { targetIsLocal?: boolean },
): number {
  const afterFirst = resolveStallTimeoutMs(env);
  if (afterFirst <= 0) return afterFirst;
  // Adaptive prompt-eval budget is a LOCAL-runtime concern (iGPU prompt eval
  // can take minutes). A silent cloud provider must still fail in 120 s —
  // byte-identical behaviour for Gemini/ChatGPT/xAI and interactive sessions.
  const isLocal = options?.targetIsLocal ?? isLocalLlmProvider(env);
  if (!isLocal) return afterFirst;
  const msPerToken = Math.max(0, parseEnvNumber(
    env.CODEBUDDY_LOCAL_PROMPT_MS_PER_TOKEN,
    DEFAULT_LOCAL_PROMPT_MS_PER_TOKEN,
  ));
  const maxMs = Math.max(afterFirst, parseEnvNumber(
    env.CODEBUDDY_STALL_MAX_MS,
    DEFAULT_STALL_MAX_MS,
  ));
  const tokens = Number.isFinite(promptTokens) ? Math.max(0, promptTokens) : 0;
  return Math.min(Math.max(afterFirst, Math.ceil(tokens * msPerToken)), maxMs);
}

const DEFAULT_LOCAL_STALL_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * Inactivity budget BETWEEN chunks, once the first one arrived.
 *
 * Cloud providers keep `CODEBUDDY_LLM_STALL_TIMEOUT_MS` (120 s). Local runtimes
 * get `max(that, CODEBUDDY_LOCAL_STALL_TIMEOUT_MS)` (default 10 min): Ollama
 * buffers the tokens of a tool call and sends nothing until the call is
 * complete, so a local model writing a whole file in one `create_file` is
 * silent for minutes on an iGPU (226.8 s measured for 1 519 tokens). With the
 * 120 s window the guard fired mid-write and the retry was refused because a
 * fragment had already been shown. A dead local server still fails, later.
 */
export function resolveInterChunkStallTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
  options?: { targetIsLocal?: boolean },
): number {
  const general = resolveStallTimeoutMs(env);
  if (general <= 0) return general;
  const isLocal = options?.targetIsLocal ?? isLocalLlmProvider(env);
  if (!isLocal) return general;
  return Math.max(general, parseEnvNumber(env.CODEBUDDY_LOCAL_STALL_TIMEOUT_MS, DEFAULT_LOCAL_STALL_TIMEOUT_MS));
}

export interface StallGuardOptions {
  /** Inactivity budget until the first chunk. Defaults to `timeoutMs`. */
  firstTokenTimeoutMs?: number | (() => number);
  /** Ignore long scheduling gaps while a local machine is suspended. */
  suspendAware?: boolean;
  /** Monotonic clock; injectable for suspend/resume regression tests. */
  now?: () => number;
  /** Abort the provider request when inactivity is confirmed. */
  onStall?: () => void;
}

/**
 * Yield the stream's chunks, failing fast when the gap between two chunks
 * exceeds `timeoutMs`. The wait for the first token uses
 * `firstTokenTimeoutMs` when provided (adaptive local prompt eval).
 */
export async function* withStallGuard<T>(
  stream: AsyncIterable<T>,
  timeoutMs: number = resolveStallTimeoutMs(),
  options?: StallGuardOptions,
): AsyncGenerator<T, void, undefined> {
  if (timeoutMs <= 0) {
    yield* stream;
    return;
  }

  const resolveFirstTimeout = (): number => {
    const val = typeof options?.firstTokenTimeoutMs === 'function'
      ? options.firstTokenTimeoutMs()
      : options?.firstTokenTimeoutMs;
    return val ?? timeoutMs;
  };
  const iterator = stream[Symbol.asyncIterator]();
  let awaitingFirst = true;
  let completed = false;
  try {
    while (true) {
      const budget = awaitingFirst ? resolveFirstTimeout() : timeoutMs;
      if (budget <= 0) {
        const rest = await iterator.next();
        if (rest.done) { completed = true; return; }
        awaitingFirst = false;
        yield rest.value;
        continue;
      }
      let timer: ReturnType<typeof setTimeout> | undefined;
      const stall = new Promise<never>((_, reject) => {
        const fail = (): void => {
          reject(new LlmStallError(budget));
          try { options?.onStall?.(); } catch { /* Inactivity remains the primary error. */ }
        };
        if (!(options?.suspendAware ?? isLocalLlmProvider())) {
          timer = setTimeout(fail, budget);
          return;
        }
        const now = options?.now ?? (() => performance.now());
        const poll = Math.min(1000, budget);
        let previous = now();
        let activeMs = 0;
        const check = (): void => {
          const current = now();
          const elapsed = Math.max(0, current - previous);
          previous = current;
          // On systems whose monotonic clock includes sleep, a delayed callback
          // must not spend the entire budget on the first tick after resume.
          // Linux's monotonic clock already excludes physical suspend time.
          if (elapsed <= Math.max(10_000, poll * 4)) activeMs += elapsed;
          if (activeMs >= budget) fail();
          else timer = setTimeout(check, Math.max(1, Math.min(poll, budget - activeMs)));
        };
        timer = setTimeout(check, poll);
      });
      let result: IteratorResult<T>;
      try {
        result = await Promise.race([iterator.next(), stall]);
      } finally {
        clearTimeout(timer);
      }
      if (result.done) { completed = true; return; }
      awaitingFirst = false;
      yield result.value;
    }
  } finally {
    if (!completed) {
      // A pending async-generator next() can keep return() queued forever.
      // Request cleanup without awaiting it; onStall aborts the transport.
      try { void Promise.resolve(iterator.return?.()).catch(() => {}); }
      catch { /* already closed */ }
    }
  }
}
