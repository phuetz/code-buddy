/**
 * Voie GPU facultative de la transcription faster-whisper (`CODEBUDDY_STT_GPU=true`).
 *
 * Sans la variable, rien n'est sondé et les scripts Python restent ceux du CPU, octet pour octet.
 * Avec elle, une admission (carte NVIDIA, VRAM libre, CTranslate2 avec CUDA) choisit la carte ; le
 * script charge alors CUDA et se replie sur le même appel CPU si le chargement, l'échauffement ou
 * une transcription échoue côté GPU. La décision d'admission vaut pour toute la durée du processus :
 * sans cela, la VRAM prise par notre propre modèle ferait basculer le travailleur à chaque demande.
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import defaults from '../config/data/voice-stt-gpu.json' with { type: 'json' };
import { getCodeBuddyPathForEnv } from '../utils/codebuddy-home.js';
import { logger } from '../utils/logger.js';

export interface SttGpuConfig {
  computeType: string;
  minFreeVramMb: number;
  /** Modèle chargé sur la carte ; `null` : le même que sur CPU. */
  model: string | null;
  /** Interpréteur Python du module GPU ; `null` : résolution automatique. */
  python: string | null;
  probeTimeoutMs: number;
}

export interface SttGpuPlan {
  python: string;
  computeType: string;
  model: string | null;
  deviceIndex: number;
}

/** Champs ajoutés par le travailleur à son message `ready` ou à une réponse. */
export interface SttGpuStatus {
  sttDevice?: string;
  sttFallback?: string | null;
}

const CONFIG_FILE = 'voice-stt-gpu.json';
const COMPUTE_TYPES = new Set([
  'int8',
  'int8_float16',
  'int8_float32',
  'int8_bfloat16',
  'float16',
  'bfloat16',
  'float32',
]);

const isText = (value: unknown): boolean => typeof value === 'string' && value.trim() !== '';
const VALIDATORS: Record<keyof SttGpuConfig, (value: unknown) => boolean> = {
  computeType: (value) => typeof value === 'string' && COMPUTE_TYPES.has(value),
  minFreeVramMb: (value) => Number.isInteger(value) && (value as number) >= 0,
  model: (value) => value === null || isText(value),
  python: (value) => value === null || isText(value),
  probeTimeoutMs: (value) => Number.isInteger(value) && (value as number) > 0,
};

let planPromise: Promise<SttGpuPlan | null> | null = null;
const reported = new Set<string>();

export function resetSttGpuForTests(): void {
  planPromise = null;
  reported.clear();
}

export function sttGpuRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.CODEBUDDY_STT_GPU?.trim().toLowerCase() === 'true';
}

function loadConfig(env: NodeJS.ProcessEnv): SttGpuConfig {
  const base = defaults as SttGpuConfig;
  const path = getCodeBuddyPathForEnv(env, CONFIG_FILE);
  if (!existsSync(path)) return base;
  try {
    const user = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
    if (!user || typeof user !== 'object' || Array.isArray(user)) throw new Error('objet attendu');
    for (const [key, value] of Object.entries(user)) {
      const valid = VALIDATORS[key as keyof SttGpuConfig];
      if (!valid || !valid(value)) throw new Error(`champ « ${key} » invalide`);
    }
    return { ...base, ...(user as Partial<SttGpuConfig>) };
  } catch (error) {
    logger.warn(
      `[stt-gpu] ${path} ignoré (${error instanceof Error ? error.message : String(error)}) : valeurs par défaut de ${CONFIG_FILE}`,
    );
    return base;
  }
}

function resolvePython(config: SttGpuConfig, defaultPython: string, env: NodeJS.ProcessEnv): string {
  const explicit = env.CODEBUDDY_STT_GPU_PYTHON?.trim() || config.python;
  if (explicit) return explicit;
  const venv =
    process.platform === 'win32'
      ? getCodeBuddyPathForEnv(env, 'voice', 'gpu-venv', 'Scripts', 'python.exe')
      : getCodeBuddyPathForEnv(env, 'voice', 'gpu-venv', 'bin', 'python');
  return existsSync(venv) ? venv : defaultPython;
}

function run(command: string, args: string[], env: NodeJS.ProcessEnv, timeout: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { env, timeout, windowsHide: true }, (error, stdout, stderr) => {
      if (!error) return resolve(String(stdout));
      const lastLine = String(stderr).trim().split('\n').pop();
      reject(new Error(lastLine || error.message));
    });
  });
}

/** Carte la plus libre, dans l'ordinal que verra CUDA (ordre PCI). */
async function pickDevice(
  env: NodeJS.ProcessEnv,
  timeout: number,
): Promise<{ deviceIndex: number; freeMb: number }> {
  let output: string;
  try {
    output = await run(
      'nvidia-smi',
      ['--query-gpu=index,memory.free', '--format=csv,noheader,nounits'],
      env,
      timeout,
    );
  } catch (error) {
    throw new Error(
      `nvidia-smi indisponible, aucune carte NVIDIA utilisable (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  let cards = output
    .split('\n')
    .map((line) => line.split(',').map((cell) => Number(cell.trim())))
    .filter((cells) => cells.length === 2 && cells.every(Number.isFinite))
    .map(([index, freeMb]) => ({ deviceIndex: index!, freeMb: freeMb! }));
  const visible = env.CUDA_VISIBLE_DEVICES?.split(',').map((item) => item.trim());
  if (visible && visible.every((item) => /^\d+$/.test(item))) {
    cards = visible.flatMap((item, ordinal) => {
      const card = cards.find((candidate) => candidate.deviceIndex === Number(item));
      return card ? [{ deviceIndex: ordinal, freeMb: card.freeMb }] : [];
    });
  }
  const best = cards.sort((a, b) => b.freeMb - a.freeMb)[0];
  if (!best) throw new Error('nvidia-smi ne liste aucune carte NVIDIA utilisable');
  return best;
}

async function admit(defaultPython: string, env: NodeJS.ProcessEnv): Promise<SttGpuPlan> {
  const config = loadConfig(env);
  const card = await pickDevice(env, config.probeTimeoutMs);
  if (card.freeMb < config.minFreeVramMb) {
    throw new Error(
      `VRAM libre insuffisante : ${card.freeMb} Mo libres, ${config.minFreeVramMb} requis`,
    );
  }
  const python = resolvePython(config, defaultPython, env);
  let devices: number;
  try {
    const output = await run(
      python,
      ['-c', sttGpuProbeScript()],
      env,
      config.probeTimeoutMs,
    );
    devices = Number(output.trim().split('\n').pop());
  } catch (error) {
    throw new Error(
      `faster-whisper avec CUDA indisponible dans '${python}' (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  if (!(devices > 0)) throw new Error(`CTranslate2 de '${python}' ne voit aucun périphérique CUDA`);
  return {
    python,
    computeType: config.computeType,
    model: config.model,
    deviceIndex: card.deviceIndex,
  };
}

/** `null` : transcription CPU historique (variable absente, ou carte refusée avec un avertissement). */
export function ensureSttGpuPlan(
  defaultPython: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<SttGpuPlan | null> {
  if (!sttGpuRequested(env)) return Promise.resolve(null);
  planPromise ??= admit(defaultPython, env).catch((error: unknown) => {
    logger.warn(
      `[stt-gpu] transcription sur CPU : ${error instanceof Error ? error.message : String(error)}`,
    );
    return null;
  });
  return planPromise;
}

/** Définitions Python communes aux travailleurs : préchargement de cuBLAS et repli CPU. */
export function sttGpuPythonLines(): string[] {
  return [
    'import ctypes, gc, importlib, inspect, os, re, sys',
    "os.environ.setdefault('CUDA_DEVICE_ORDER', 'PCI_BUS_ID')",
    'def cb_preload():',
    '    try:',
    "        base = os.path.join(list(importlib.import_module('nvidia.cublas').__path__)[0], 'lib')",
    "        for name in ('libcublasLt.so.12', 'libcublas.so.12'):",
    '            ctypes.CDLL(os.path.join(base, name), mode=ctypes.RTLD_GLOBAL)',
    '    except Exception:',
    '        pass',
    'class CbWhisper:',
    '    def __init__(self, load_gpu, load_cpu):',
    '        self.load_cpu = load_cpu',
    '        self.reason = None',
    '        try:',
    '            cb_preload()',
    '            import numpy as np',
    '            self.model = load_gpu()',
    '            segs, _ = self.model.transcribe(np.zeros(16000, dtype=np.float32))',
    '            list(segs)',
    "            self.device = 'cuda'",
    '        except Exception as exc:',
    '            self.fall(exc)',
    '        def transcribe(audio, **kwargs):',
    '            return self.run(audio, kwargs)',
    '        transcribe.__signature__ = inspect.signature(self.model.transcribe)',
    '        self.transcribe = transcribe',
    '    def fall(self, exc):',
    "        self.reason = (type(exc).__name__ + ': ' + str(exc))[:300]",
    "        print('[stt-gpu] repli CPU : ' + self.reason, file=sys.stderr, flush=True)",
    '        self.model = None',
    '        gc.collect()',
    '        self.model = self.load_cpu()',
    "        self.device = 'cpu'",
    '    def run(self, audio, kwargs):',
    "        if self.device == 'cpu':",
    '            return self.model.transcribe(audio, **kwargs)',
    '        try:',
    '            segs, info = self.model.transcribe(audio, **kwargs)',
    '            return iter(list(segs)), info',
    '        except (RuntimeError, MemoryError) as exc:',
    "            if not re.search('cuda|cublas|cudnn|out of memory', str(exc), re.IGNORECASE):",
    '                raise',
    '            self.fall(exc)',
    '            return self.model.transcribe(audio, **kwargs)',
    '    def status(self):',
    "        return {'sttDevice': self.device, 'sttFallback': self.reason}",
  ];
}

/**
 * Sonde d'admission, dans un processus jetable : cuBLAS doit se charger avant qu'un travailleur
 * ouvre un contexte CUDA (qu'un repli tardif ne rendrait qu'à la fin du processus).
 */
export function sttGpuProbeScript(): string {
  return [
    ...sttGpuPythonLines(),
    'cb_preload()',
    "if sys.platform.startswith('linux'):",
    "    ctypes.CDLL('libcublas.so.12')",
    'import faster_whisper, ctranslate2',
    'print(ctranslate2.get_cuda_device_count())',
  ].join('\n');
}

/** Expression Python qui charge le modèle sur la carte, avec `cpuCall` en repli. */
export function cbWhisperCall(plan: SttGpuPlan, modelExpr: string, cpuCall: string): string {
  const gpuModel = plan.model ? JSON.stringify(plan.model) : modelExpr;
  return `CbWhisper(lambda: WhisperModel(${gpuModel}, device='cuda', device_index=${plan.deviceIndex}, compute_type=${JSON.stringify(plan.computeType)}), lambda: ${cpuCall})`;
}

/**
 * Lignes qui créent `m`. `modelExpr` est l'expression Python du modèle CPU et `cpuCall` l'appel CPU
 * historique ; sans plan, la seule ligne produite est `m = <cpuCall>`.
 */
export function whisperModelLines(plan: SttGpuPlan | null, modelExpr: string, cpuCall: string): string[] {
  if (!plan) return [`m = ${cpuCall}`];
  return [...sttGpuPythonLines(), `m = ${cbWhisperCall(plan, modelExpr, cpuCall)}`];
}

/** Annonce une fois le périphérique réellement utilisé, et chaque motif de repli. */
export function reportSttGpuStatus(status: SttGpuStatus): void {
  if (!status.sttDevice) return;
  const key = `${status.sttDevice}:${status.sttFallback ?? ''}`;
  if (reported.has(key)) return;
  reported.add(key);
  if (status.sttDevice === 'cuda') logger.info('[stt-gpu] transcription sur GPU NVIDIA (CUDA)');
  else logger.warn(`[stt-gpu] transcription repliée sur CPU : ${status.sttFallback ?? 'motif inconnu'}`);
}
