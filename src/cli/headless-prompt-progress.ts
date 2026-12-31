import { t } from '../i18n/index.js';
import { isLocalLlmProvider } from '../config/headless-local-prompt.js';

/**
 * TTY-only wait indicator for `buddy -p`. The sequential collector buffers
 * response text and tool arguments, so receiving tokens is not visible output.
 */

export interface HeadlessPromptProgressIo {
  isTTY?: boolean;
}

export interface HeadlessPromptProgressWriter {
  write: (chunk: string) => void;
}

export function shouldShowHeadlessPromptProgress(
  env: NodeJS.ProcessEnv = process.env,
  stdout: HeadlessPromptProgressIo = process.stdout,
): boolean {
  if (env.CODEBUDDY_HEADLESS !== 'true') return false;
  if (env.CODEBUDDY_QUIET === 'true' || env.CODEBUDDY_QUIET === '1') return false;
  return stdout.isTTY === true;
}

export function formatLocalPromptActivity(inputTokens?: number): string {
  const tokens = inputTokens !== undefined && Number.isFinite(inputTokens)
    ? t('progress.input_tokens', { count: String(Math.max(0, Math.round(inputTokens))) }) : '';
  return `${t('progress.local_prompt')}…${tokens}`;
}

export function formatHeadlessPromptProgress(elapsedSeconds: number, receiving = false, inputTokens?: number): string {
  const phase = receiving ? t('progress.response')
    : inputTokens === undefined ? t('progress.prompt') : formatLocalPromptActivity(inputTokens).replace('…', '');
  return `\r\x1b[2K${phase}… (${Math.max(0, Math.round(elapsedSeconds))} s)`;
}

export function startHeadlessPromptProgress(options?: {
  env?: NodeJS.ProcessEnv;
  stdout?: HeadlessPromptProgressIo;
  stderr?: HeadlessPromptProgressWriter;
  now?: () => number;
  intervalMs?: number;
  inputTokens?: number;
  targetIsLocal?: boolean;
}): { onFirstToken: () => void; stop: () => void } {
  const env = options?.env ?? process.env;
  const stdout = options?.stdout ?? process.stdout;
  if (!(options?.targetIsLocal ?? isLocalLlmProvider(env)) || !shouldShowHeadlessPromptProgress(env, stdout)) {
    return { onFirstToken() {}, stop() {} };
  }
  const write = options?.stderr?.write.bind(options.stderr)
    ?? ((chunk: string) => { process.stderr.write(chunk); });
  const now = options?.now ?? Date.now;
  const started = now();
  const intervalMs = options?.intervalMs ?? 10_000;
  let visible = false;
  let receiving = false;
  const tick = (): void => {
    const seconds = (now() - started) / 1000;
    write(formatHeadlessPromptProgress(seconds, receiving, options?.inputTokens));
    visible = true;
  };
  if (options?.inputTokens !== undefined) tick();
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  const stop = (): void => {
    clearInterval(timer);
    if (visible) {
      write('\r\x1b[2K');
      visible = false;
    }
  };
  return { onFirstToken: () => { receiving = true; }, stop };
}
