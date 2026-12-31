/**
 * Voice contract (CODEBUDDY_VOICE_CONTRACT): what the adapters will launch, and
 * whether it is present. One source for both, so detection cannot report an
 * engine the adapters would never start. Synchronous: filesystem only, no
 * spawn, no network.
 */
import { existsSync, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';

type SttEngine = 'faster-whisper' | 'parakeet';
type TtsEngine = 'piper' | 'pocket' | 'voicebox';
export const CONTRACT_TTS_ENGINES: readonly TtsEngine[] = ['piper', 'pocket', 'voicebox'];

/** Engines tried in order for a requested TTS engine; empty when the request is invalid. */
export function ttsEnginePlan(requested: string): TtsEngine[] {
  return requested === 'voicebox' ? ['voicebox', 'pocket', 'piper'] : requested === 'pocket' ? ['pocket', 'piper'] : requested === 'piper' ? ['piper'] : [];
}
export function sttEnginePlan(engine: SttEngine): SttEngine[] {
  return [engine, engine === 'parakeet' ? 'faster-whisper' : 'parakeet'];
}

export const piperCommand = (env: NodeJS.ProcessEnv = process.env) => env.CODEBUDDY_PIPER_BIN ?? 'piper';
export const pocketCommand = (env: NodeJS.ProcessEnv = process.env) => env.CODEBUDDY_POCKET_BIN ?? 'pocket-tts';
export const speechPython = (env: NodeJS.ProcessEnv = process.env) => env.CODEBUDDY_SPEECH_PYTHON ?? 'python3';
export const piperVoice = (env: NodeJS.ProcessEnv = process.env, voice?: string) => voice ?? env.CODEBUDDY_TTS_PIPER_MODEL ?? env.CODEBUDDY_TTS_VOICE;

function isExecutableFile(file: string): boolean {
  try {
    const stat = statSync(file);
    return stat.isFile() && (process.platform === 'win32' || (stat.mode & 0o111) !== 0);
  } catch { return false; }
}
/** A path is checked as is; a bare name only through PATH, never the working directory. */
export function findExecutable(command: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!command) return undefined;
  if (/[\\/]/.test(command)) return isExecutableFile(command) ? command : undefined;
  const extensions = process.platform === 'win32' ? ['', ...(env.PATHEXT ?? '.EXE;.CMD;.BAT').split(';')] : [''];
  for (const dir of (env.PATH ?? '').split(delimiter).filter(Boolean)) {
    for (const extension of extensions) {
      const candidate = join(dir, command + extension);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return undefined;
}

export function ttsEngineInstalled(engine: TtsEngine, env: NodeJS.ProcessEnv = process.env, voice?: string): boolean {
  if (engine === 'voicebox') return Boolean(env.CODEBUDDY_VOICEBOX_PROFILE?.trim()); // an HTTP service: configured, not probed
  if (engine === 'pocket') return Boolean(findExecutable(pocketCommand(env), env));
  const model = piperVoice(env, voice);
  return Boolean(findExecutable(piperCommand(env), env) && model?.endsWith('.onnx') && existsSync(model));
}
/** The interpreter must be configured explicitly: a bare python3 proves no speech model. */
export function sttEngineInstalled(engine: SttEngine, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!env.CODEBUDDY_SPEECH_PYTHON || !findExecutable(env.CODEBUDDY_SPEECH_PYTHON, env)) return false;
  if (engine === 'faster-whisper') return true;
  const dir = env.CODEBUDDY_PARAKEET_MODEL_DIR;
  try { return Boolean(dir && statSync(dir).isDirectory()); } catch { return false; }
}

export function ttsPlanAvailable(requested: string, env: NodeJS.ProcessEnv = process.env, voice?: string): boolean {
  return ttsEnginePlan(requested).some(engine => ttsEngineInstalled(engine, env, voice));
}
export function sttPlanAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  const requested = env.CODEBUDDY_SPEECH_ENGINE ?? 'faster-whisper';
  const engine = requested === 'auto' ? 'faster-whisper' : requested;
  if (engine !== 'faster-whisper' && engine !== 'parakeet') return false;
  return sttEnginePlan(engine).some(candidate => sttEngineInstalled(candidate, env));
}
