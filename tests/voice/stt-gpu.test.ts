/**
 * STT GPU opt-in (`CODEBUDDY_STT_GPU`). Aucun GPU requis : `nvidia-smi` et l'interpréteur sont des
 * doublures, et la bascule Python est exercée avec un `numpy` factice.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ensureSttGpuPlan,
  resetSttGpuForTests,
  sttGpuProbeScript,
  sttGpuPythonLines,
} from '../../src/voice/stt-gpu.js';
import { closeIdleSpeechWorkers, transcribeWav } from '../../src/sensory/speech-reaction.js';
import { ConversationStt } from '../../src/sensory/conversation-stt.js';
import { createSpeechAdapters } from '../../src/voice/speech-adapters.js';
import { runVoiceCommand } from '../../src/cli/voice-command.js';
import { OPERATOR_ONLY_ENV } from '../../src/security/operator-env-snapshot.js';
import { logger } from '../../src/utils/logger.js';
import { makeTmpDir, removeTestDir, repoScratchRoot } from '../helpers/tmp.js';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const posix = process.platform !== 'win32';
const hasPython = posix && spawnSync('python3', ['--version']).status === 0;

let dir = '';

function executable(name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
}

/** Interpréteur factice : répond à la sonde CUDA et au protocole du travailleur résident. */
function fakePython(name: string, cudaDevices = 1): string {
  const log = join(dir, `${name}.log`);
  return executable(
    name,
    `#!${process.execPath}
const fs = require('fs');
const script = process.argv[process.argv.indexOf('-c') + 1];
if (script.includes('get_cuda_device_count')) {
  fs.appendFileSync(${JSON.stringify(log)}, 'PROBE\\n');
  if (${cudaDevices} < 0) {
    console.error('OSError: libcublas.so.12: cannot open shared object file');
    process.exit(1);
  }
  console.log(${cudaDevices});
  process.exit(0);
}
fs.appendFileSync(${JSON.stringify(log)}, 'SCRIPT\\n' + script + '\\nEND\\n');
const adapter = script.includes('engine, model_path');
const text = 'bonjour depuis ${name}';
console.log(JSON.stringify({ ready: true, verified: true, ...(script.includes('CbWhisper') ? { sttDevice: 'cuda' } : {}) }));
require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
  console.log(JSON.stringify(adapter
    ? { segments: [{ text, startSeconds: 0, endSeconds: 1 }], language: 'fr' }
    : { id: JSON.parse(line).id, text }));
});
`,
  );
}

function fakeNvidiaSmi(freeMb: number): void {
  executable('nvidia-smi', `#!/bin/sh\necho ran >> "${join(dir, 'smi.log')}"\necho "0, ${freeMb}"\n`);
}

const logOf = (name: string): string => {
  try {
    return readFileSync(join(dir, name), 'utf8');
  } catch {
    return '';
  }
};

describe.skipIf(!posix)('STT GPU opt-in', () => {
  beforeEach(async () => {
    dir = makeTmpDir('stt-gpu-', repoScratchRoot(repoRoot));
    // Les interpréteurs factices utilisent require() : le dépôt est en ESM.
    writeFileSync(join(dir, 'package.json'), '{ "type": "commonjs" }');
    vi.stubEnv('PATH', `${dir}${delimiter}/usr/bin${delimiter}/bin`);
    vi.stubEnv('CODEBUDDY_HOME', join(dir, 'home'));
    vi.stubEnv('CODEBUDDY_VOICE_CONTRACT', '');
    vi.stubEnv('CODEBUDDY_VOICE_CONVERSATION', '');
    vi.stubEnv('CODEBUDDY_SPEECH_ENGINE', 'faster-whisper');
    vi.stubEnv('CODEBUDDY_SPEECH_WORKER', 'true');
    vi.stubEnv('CODEBUDDY_SPEECH_MODEL', 'small');
    vi.stubEnv('CODEBUDDY_STT_GPU', '');
    vi.stubEnv('CODEBUDDY_STT_GPU_PYTHON', '');
    vi.stubEnv('CODEBUDDY_SPEECH_PYTHON', fakePython('cpu-python'));
    resetSttGpuForTests();
    await closeIdleSpeechWorkers();
  });

  afterEach(async () => {
    await closeIdleSpeechWorkers();
    resetSttGpuForTests();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await removeTestDir(dir);
  });

  it('sans la variable : script CPU historique, aucune sonde de carte', async () => {
    fakeNvidiaSmi(12000);
    await expect(transcribeWav(join(dir, 'a.wav'))).resolves.toBe('bonjour depuis cpu-python');
    const script = logOf('cpu-python.log');
    expect(script).toContain(`m = WhisperModel("small", device='cpu', compute_type='int8')`);
    expect(script).not.toContain('CbWhisper');
    expect(script).not.toContain('PROBE');
    expect(logOf('smi.log')).toBe('');
  });

  it('avec la variable et assez de VRAM : travailleur GPU avec repli intégré', async () => {
    fakeNvidiaSmi(12000);
    vi.stubEnv('CODEBUDDY_STT_GPU', 'true');
    vi.stubEnv('CODEBUDDY_STT_GPU_PYTHON', fakePython('gpu-python'));
    await expect(transcribeWav(join(dir, 'a.wav'))).resolves.toBe('bonjour depuis gpu-python');
    await transcribeWav(join(dir, 'b.wav'));
    const log = logOf('gpu-python.log');
    expect(log).toContain('class CbWhisper');
    expect(log).toContain(`device='cuda', device_index=0, compute_type="int8_float16"`);
    // Même repli CPU que sans la variable.
    expect(log).toContain(`WhisperModel("small", device='cpu', compute_type='int8')`);
    // Une seule sonde et un seul travailleur pour deux transcriptions.
    expect(log.match(/^PROBE$/gm)).toHaveLength(1);
    // L'admission vérifie cuBLAS avant tout travail sur la carte.
    expect(sttGpuProbeScript()).toContain("ctypes.CDLL('libcublas.so.12')");
    expect(log.match(/^SCRIPT$/gm)).toHaveLength(1);
    expect(logOf('cpu-python.log')).toBe('');
  });

  it.each([
    ['VRAM libre insuffisante', () => fakeNvidiaSmi(300), 1, /VRAM libre insuffisante.*300.*1200/],
    ['pas de carte NVIDIA', () => {}, 1, /nvidia-smi/],
    ['CTranslate2 sans CUDA', () => fakeNvidiaSmi(12000), 0, /CUDA/],
    ['cuBLAS absent', () => fakeNvidiaSmi(12000), -1, /libcublas\.so\.12/],
  ])('repli CPU identique et message clair : %s', async (_label, smi, devices, message) => {
    smi();
    vi.stubEnv('PATH', dir);
    vi.stubEnv('CODEBUDDY_STT_GPU', 'true');
    vi.stubEnv('CODEBUDDY_STT_GPU_PYTHON', fakePython('gpu-python', devices));
    const warn = vi.spyOn(logger, 'warn');
    await expect(transcribeWav(join(dir, 'a.wav'))).resolves.toBe('bonjour depuis cpu-python');
    await transcribeWav(join(dir, 'b.wav'));
    expect(logOf('cpu-python.log')).not.toContain('CbWhisper');
    const gpuWarnings = warn.mock.calls.map(([text]) => String(text)).filter((t) => t.includes('[stt-gpu]'));
    expect(gpuWarnings).toHaveLength(1);
    expect(gpuWarnings[0]).toMatch(message);
  });

  it.each([
    ['', 'cpu-python'],
    ['true', 'gpu-python'],
  ])('conversation et service vocal suivent la variable (%j)', async (value, expected) => {
    fakeNvidiaSmi(12000);
    vi.stubEnv('CODEBUDDY_STT_GPU', value);
    vi.stubEnv('CODEBUDDY_STT_GPU_PYTHON', fakePython('gpu-python'));
    const conversation = new ConversationStt();
    const adapters = createSpeechAdapters();
    try {
      await expect(conversation.transcribe(join(dir, 'a.wav'))).resolves.toBe(`bonjour depuis ${expected}`);
      const context = { signal: new AbortController().signal, remainingMs: () => 5000 };
      await expect(adapters.stt['faster-whisper'](join(dir, 'a.wav'), context)).resolves.toMatchObject({
        text: `bonjour depuis ${expected}`,
      });
    } finally {
      conversation.close();
      adapters.close();
    }
    const log = logOf(`${expected}.log`);
    expect(log.match(/^SCRIPT$/gm)).toHaveLength(2);
    expect(log.match(/CbWhisper\(lambda/g)?.length ?? 0).toBe(value ? 2 : 0);
    expect(log).toContain("WhisperModel(sys.argv[1], device='cpu', compute_type='int8', cpu_threads=4, num_workers=1)");
    expect(log).toContain("WhisperModel(model_path, device='cpu', compute_type='int8', cpu_threads=4, num_workers=1)");
    if (!value) expect(log).not.toContain('sttDevice');
  });

  it.each([
    ['', 2],
    ['true', 1],
  ])('buddy voice garde un travailleur résident avec la variable (%j)', async (value, launches) => {
    fakeNvidiaSmi(12000);
    vi.stubEnv('CODEBUDDY_SPEECH_WORKER', '');
    vi.stubEnv('CODEBUDDY_SENSORY_SPEECH', '');
    vi.stubEnv('CODEBUDDY_STT_GPU', value);
    vi.stubEnv('CODEBUDDY_STT_GPU_PYTHON', fakePython('gpu-python'));
    await runVoiceCommand({
      maxRounds: 2,
      record: async () => join(dir, 'a.wav'),
      onHeard: async () => {},
      print: () => {},
    });
    const log = logOf(value ? 'gpu-python.log' : 'cpu-python.log');
    expect(log.match(/^SCRIPT$/gm)).toHaveLength(launches);
    // La résidence ne vaut que pour la durée de la commande, sans toucher à l'environnement.
    expect(process.env.CODEBUDDY_SPEECH_WORKER).toBe('');
    await transcribeWav(join(dir, 'b.wav'));
    await transcribeWav(join(dir, 'b.wav'));
    expect(logOf(value ? 'gpu-python.log' : 'cpu-python.log').match(/^SCRIPT$/gm)).toHaveLength(launches + 2);
  });

  it('buddy voice charge le modèle GPU pendant que l’utilisateur parle', async () => {
    fakeNvidiaSmi(12000);
    vi.stubEnv('CODEBUDDY_SPEECH_WORKER', '');
    vi.stubEnv('CODEBUDDY_SENSORY_SPEECH', '');
    vi.stubEnv('CODEBUDDY_STT_GPU', 'true');
    vi.stubEnv('CODEBUDDY_STT_GPU_PYTHON', fakePython('gpu-python'));
    let loadedWhileRecording = false;
    await runVoiceCommand({
      maxRounds: 1,
      // « Parle » jusqu'à voir le travailleur lancé, sans dépasser 5 s.
      record: async () => {
        for (let i = 0; i < 500 && !loadedWhileRecording; i++) {
          loadedWhileRecording = /^SCRIPT$/m.test(logOf('gpu-python.log'));
          if (!loadedWhileRecording) await new Promise((resolve) => setTimeout(resolve, 10));
        }
        return join(dir, 'a.wav');
      },
      onHeard: async () => {},
      print: () => {},
    });
    expect(loadedWhileRecording).toBe(true);
    expect(logOf('gpu-python.log').match(/^SCRIPT$/gm)).toHaveLength(1);
  });

  it('fermeture pendant l’admission : aucun travailleur lancé après coup', async () => {
    fakeNvidiaSmi(12000);
    vi.stubEnv('CODEBUDDY_STT_GPU', 'true');
    vi.stubEnv('CODEBUDDY_STT_GPU_PYTHON', fakePython('gpu-python'));
    const conversation = new ConversationStt();
    const pending = conversation.prepare(5000);
    // Laisse `start()` ouvrir l'admission (elle attend un processus) avant de fermer.
    await new Promise((resolve) => setImmediate(resolve));
    conversation.close(new Error('arrêt demandé'));
    await expect(pending).rejects.toThrow('arrêt demandé');
    await ensureSttGpuPlan('python3');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(logOf('gpu-python.log')).not.toContain('SCRIPT');
  });

  it('surcharge utilisateur validée, valeur invalide ignorée avec avertissement', async () => {
    fakeNvidiaSmi(3000);
    mkdirSync(join(dir, 'home'), { recursive: true });
    const config = join(dir, 'home', 'voice-stt-gpu.json');
    writeFileSync(config, JSON.stringify({ computeType: 'float16', model: 'large-v3-turbo' }));
    const python = fakePython('gpu-python');
    const env = { ...process.env, CODEBUDDY_STT_GPU: 'true', CODEBUDDY_STT_GPU_PYTHON: python };
    await expect(ensureSttGpuPlan('python3', env)).resolves.toEqual({
      python,
      computeType: 'float16',
      model: 'large-v3-turbo',
      deviceIndex: 0,
    });
    resetSttGpuForTests();
    writeFileSync(config, '{ "minFreeVramMb": "beaucoup" }');
    const warn = vi.spyOn(logger, 'warn');
    await expect(ensureSttGpuPlan('python3', env)).resolves.toMatchObject({ computeType: 'int8_float16' });
    expect(warn.mock.calls.flat().join(' ')).toContain('voice-stt-gpu.json');
  });

  it('un .env de projet ne peut ni activer la voie ni choisir l’interpréteur', () => {
    expect(OPERATOR_ONLY_ENV).toContain('CODEBUDDY_STT_GPU');
    expect(OPERATOR_ONLY_ENV).toContain('CODEBUDDY_STT_GPU_PYTHON');
  });

  it.skipIf(!hasPython)('bascule Python : chargement ou VRAM en échec → CPU, erreur de fichier conservée', () => {
    mkdirSync(join(dir, 'stub'), { recursive: true });
    writeFileSync(join(dir, 'stub', 'numpy.py'), 'float32 = None\ndef zeros(n, dtype=None):\n    return "silence"\n');
    const program = [
      ...sttGpuPythonLines(),
      'class Model:',
      '    def __init__(self, name, fail=False): self.name, self.fail = name, fail',
      '    def transcribe(self, audio, **kw):',
      '        if audio == "bad": raise ValueError("fichier illisible")',
      '        if self.fail and audio != "silence": raise RuntimeError("CUDA failed with error out of memory")',
      '        return iter([self.name]), None',
      'def broken(): raise RuntimeError("Library libcublas.so.12 is not found")',
      'a = CbWhisper(broken, lambda: Model("cpu"))',
      'print(a.device, list(a.transcribe("x")[0]), a.status()["sttFallback"])',
      'b = CbWhisper(lambda: Model("gpu", fail=True), lambda: Model("cpu"))',
      'print(b.device)',
      'try: b.transcribe("bad")',
      'except ValueError as e: print("gardé", b.device, e)',
      'print(list(b.transcribe("x")[0]), b.device)',
    ].join('\n');
    const run = spawnSync('python3', ['-c', program], {
      encoding: 'utf8',
      env: { PATH: '/usr/bin:/bin', PYTHONPATH: join(dir, 'stub') },
    });
    expect(run.stderr.match(/\[stt-gpu\] repli CPU/g)).toHaveLength(2);
    expect(run.status).toBe(0);
    expect(run.stdout.trim().split('\n')).toEqual([
      "cpu ['cpu'] RuntimeError: Library libcublas.so.12 is not found",
      'cuda',
      'gardé cuda fichier illisible',
      "['cpu'] cpu",
    ]);
  });
});
