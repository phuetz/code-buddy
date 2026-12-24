/** Local, single-engine adapters: no cloud, auto-install, speaker or implicit fallback. */
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createInterface, type Interface } from 'node:readline';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { tmpdir } from 'node:os';
import type { SpeechAdapters, SpeechContext, SpeechTranscript, SttEngine } from './speech-service.js';
import { filterWhisperSegments } from '../sensory/conversation-detectors.js';
import { resolvePocketLanguage } from '../talk-mode/providers/pocket-tts.js';
import { piperCommand, piperVoice, pocketCommand, speechPython } from './speech-availability.js';
import {
  cbWhisperCall, ensureSttGpuPlan, reportSttGpuStatus, sttGpuPythonLines, sttGpuRequested,
  type SttGpuPlan, type SttGpuStatus,
} from './stt-gpu.js';

export async function runSpeechCommand(command: string, args: string[], ctx: SpeechContext, input?: string, cwd?: string): Promise<void> {
  ctx.signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['pipe', 'ignore', 'pipe'], cwd, env: { ...process.env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' } });
    let stderr = '';
    const cancel = () => { child.kill('SIGKILL'); };
    ctx.signal.addEventListener('abort', cancel, { once: true });
    if (ctx.signal.aborted) cancel();
    child.stderr.on('data', data => { stderr = (stderr + String(data)).slice(-1500); });
    child.stdin.on('error', () => {});
    const cleanup = () => ctx.signal.removeEventListener('abort', cancel);
    child.on('error', error => { cleanup(); reject(error); });
    child.on('close', code => {
      cleanup();
      if (ctx.signal.aborted) reject(ctx.signal.reason);
      else if (code !== 0) reject(new Error(`Speech process exited ${code}: ${stderr}`));
      else resolve();
    });
    child.stdin.end(input);
  });
}
const CPU_MODEL = "WhisperModel(model_path, device='cpu', compute_type='int8', cpu_threads=4, num_workers=1)";
const WORKER = `
import json, sys, wave
import numpy as np
engine, model_path, lang = sys.argv[1:4]
if engine == 'faster-whisper':
    from faster_whisper import WhisperModel
    model = ${CPU_MODEL}
    list(model.transcribe(np.zeros(16000, dtype=np.float32), language=lang or None, beam_size=1, vad_filter=False, condition_on_previous_text=False)[0])
else:
    import sherpa_onnx
    model = sherpa_onnx.OfflineRecognizer.from_transducer(encoder=model_path+'/encoder.int8.onnx', decoder=model_path+'/decoder.int8.onnx', joiner=model_path+'/joiner.int8.onnx', tokens=model_path+'/tokens.txt', num_threads=4, decoding_method='greedy_search', model_type='nemo_transducer')
    stream = model.create_stream()
    stream.accept_waveform(16000, np.zeros(16000, dtype=np.float32))
    model.decode_stream(stream)
print(json.dumps({'ready': True}), flush=True)
for line in sys.stdin:
    try:
        req = json.loads(line)
        if engine == 'faster-whisper':
            segments, info = model.transcribe(req['file'], language=lang or None, beam_size=5, vad_filter=False, condition_on_previous_text=False, initial_prompt='Conversation en français avec Lisa. Questions courantes, calculs, oui et non.')
            result = [{'text': s.text, 'startSeconds': s.start, 'endSeconds': s.end} for s in segments]
        else:
            with wave.open(req['file'], 'rb') as wav:
                if wav.getsampwidth() != 2: raise RuntimeError('Parakeet requires PCM16 WAV')
                sr, channels = wav.getframerate(), wav.getnchannels()
                audio = np.frombuffer(wav.readframes(wav.getnframes()), dtype=np.int16).astype(np.float32)/32768.0
                if channels > 1: audio = audio.reshape(-1, channels)[:,0]
            stream = model.create_stream()
            stream.accept_waveform(sr, audio)
            model.decode_stream(stream)
            result = [{'text': stream.result.text, 'startSeconds': 0, 'endSeconds': len(audio)/sr}]
        print(json.dumps({'segments': result, 'language': info.language if engine == 'faster-whisper' else 'multilingual'}), flush=True)
    except Exception as exc:
        print(json.dumps({'error': str(exc)}), flush=True)
`;
/** Sans plan GPU, le script CPU historique inchangé. */
export function speechWorkerScript(gpu: SttGpuPlan | null): string {
  if (!gpu) return WORKER;
  return WORKER
    .replace("engine, model_path, lang = sys.argv[1:4]", line => [...sttGpuPythonLines(), line].join('\n'))
    .replace(`    model = ${CPU_MODEL}`, () => `    model = ${cbWhisperCall(gpu, 'model_path', CPU_MODEL)}`)
    .replace("print(json.dumps({'ready': True}), flush=True)", "print(json.dumps({'ready': True, **model.status()}), flush=True)")
    .replace("if engine == 'faster-whisper' else 'multilingual'}), flush=True)", "if engine == 'faster-whisper' else 'multilingual', **model.status()}), flush=True)");
}
class SttWorker {
  private generation = 0;
  private child?: ChildProcessWithoutNullStreams;
  private lines?: Interface;
  private ready?: Promise<void>;
  private rejectReady?: (error: Error) => void;
  private pending?: { resolve: (result: SpeechTranscript) => void; reject: (error: Error) => void };
  private key = '';
  private queue: Promise<unknown> = Promise.resolve();
  close(error = new Error('Speech worker closed')): void {
    const child = this.child; this.child = undefined; this.generation++;
    this.rejectReady?.(error); this.pending?.reject(error);
    this.pending = undefined; this.ready = undefined; this.rejectReady = undefined;
    this.lines?.close(); this.lines = undefined;
    child?.stdin.destroy(); child?.kill('SIGKILL');
  }
  private start(engine: SttEngine, ctx: SpeechContext): Promise<void> {
    const model = ctx.model ?? (engine === 'faster-whisper' ? process.env.CODEBUDDY_SPEECH_MODEL ?? 'small' : process.env.CODEBUDDY_PARAKEET_MODEL_DIR);
    if (!model) throw new Error('CODEBUDDY_PARAKEET_MODEL_DIR is required');
    const python = speechPython();
    const configuredLanguage = ctx.language ?? process.env.CODEBUDDY_SPEECH_LANG ?? 'fr';
    const language = configuredLanguage === 'auto' ? '' : configuredLanguage;
    const key = JSON.stringify([engine, model, python, language]);
    if (this.ready && this.key === key) return this.ready;
    this.close(); this.key = key;
    this.ready = new Promise<void>((resolve, reject) => {
      this.rejectReady = reject;
      const launch = (gpu: SttGpuPlan | null): void => {
        const child = spawn(gpu?.python ?? python, ['-u', '-c', speechWorkerScript(gpu), engine, model, language], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' } });
        this.child = child; let stderr = ''; let buffered = 0;
        this.lines = createInterface({ input: child.stdout });
        child.stdout.on('data', data => { buffered += data.length; if (buffered > 4 * 1024 * 1024) this.close(new Error('Oversized speech response')); });
        this.lines.on('line', line => {
          if (this.child !== child) return;
          buffered = 0;
          try {
            const result = JSON.parse(line) as SttGpuStatus & { ready?: boolean; error?: string; segments?: unknown; language?: string };
            if (gpu) reportSttGpuStatus(result);
            if (result.ready === true) { resolve(); return; }
            const pending = this.pending; if (!pending) return;
            this.pending = undefined;
            if (result.error) { pending.reject(new Error(String(result.error))); return; }
            if (!Array.isArray(result.segments) || !result.segments.every((s: { text: unknown; startSeconds: unknown; endSeconds: unknown }) => typeof s.text === 'string' && Number.isFinite(s.startSeconds) && Number.isFinite(s.endSeconds))) {
              pending.reject(new Error('Invalid speech response')); return;
            }
            const segments = result.segments as SpeechTranscript['segments'];
            const filtered = segments.filter(s => filterWhisperSegments([s.text]));
            pending.resolve({ text: filterWhisperSegments(filtered.map(s => s.text)), segments: filtered, language: result.language });
          } catch { this.close(new Error('Invalid speech JSON')); }
        });
        child.stderr.on('data', data => { stderr = (stderr + String(data)).slice(-1500); });
        child.stdin.on('error', error => { if (this.child === child) this.close(error); });
        child.on('error', error => { if (this.child === child) this.close(error); });
        child.on('close', code => { if (this.child === child) this.close(new Error(`Speech worker exited ${code}: ${stderr}`)); });
      };
      if (engine !== 'faster-whisper' || !sttGpuRequested()) launch(null);
      else {
        // `close()` pendant l'admission change de génération : rien ne doit alors être lancé.
        const generation = this.generation;
        void ensureSttGpuPlan(python)
          .then(gpu => { if (this.generation === generation) launch(gpu); })
          .catch(reject);
      }
    });
    return this.ready;
  }
  run(engine: SttEngine, ctx: SpeechContext, file?: string): Promise<SpeechTranscript> {
    const job = this.queue.then(async () => {
      ctx.signal.throwIfAborted();
      const cancel = () => this.close(ctx.signal.reason);
      ctx.signal.addEventListener('abort', cancel, { once: true });
      try {
        await this.start(engine, ctx);
        ctx.signal.throwIfAborted();
        if (!file) return { text: '', segments: [] };
        return await new Promise<SpeechTranscript>((resolve, reject) => {
          this.pending = { resolve, reject };
          this.child!.stdin.write(JSON.stringify({ file }) + '\n');
        });
      } finally { ctx.signal.removeEventListener('abort', cancel); }
    });
    this.queue = job.catch(() => {}); return job;
  }
}
function wav(audio: Buffer): Buffer {
  if (audio.length <= 44 || audio.toString('ascii', 0, 4) !== 'RIFF' || audio.toString('ascii', 8, 12) !== 'WAVE') throw new Error('Engine produced no WAV');
  return audio;
}
export function createSpeechAdapters(): SpeechAdapters {
  const workers = { 'faster-whisper': new SttWorker(), parakeet: new SttWorker() };
  const fileSynthesis = async (engine: 'piper' | 'pocket', text: string, ctx: SpeechContext) => {
    const dir = await mkdtemp(join(tmpdir(), 'cb-speech-engine-'));
    try {
      ctx.signal.throwIfAborted();
      if (engine === 'piper') {
        const voice = piperVoice(process.env, ctx.voice);
        if (!voice || !voice.endsWith('.onnx')) throw new Error('Piper requires a local .onnx voice');
        await runSpeechCommand(piperCommand(), ['--model', voice, '--output_file', join(dir, 'tts_output.wav')], ctx, text + '\n');
      } else {
        // One installed CLI, no launcher probing, server startup, uvx or download.
        // French exists only as `french_24l`; codes such as `fr` are mapped, not passed raw.
        const language = resolvePocketLanguage(ctx.language ?? process.env.CODEBUDDY_POCKET_LANG ?? 'fr');
        await runSpeechCommand(pocketCommand(), ['generate', '--language', language, '--voice', process.env.CODEBUDDY_POCKET_VOICE ?? 'estelle', '--text', text], ctx, undefined, dir);
      }
      ctx.signal.throwIfAborted();
      return wav(await readFile(join(dir, 'tts_output.wav')));
    } finally { await rm(dir, { recursive: true, force: true }); }
  };
  return {
    stt: { 'faster-whisper': (file, ctx) => workers['faster-whisper'].run('faster-whisper', ctx, file), parakeet: async (file, ctx) => {
      if (extname(file).toLowerCase() === '.wav') return workers.parakeet.run('parakeet', ctx, file);
      const dir = await mkdtemp(join(tmpdir(), 'cb-parakeet-'));
      try {
        const wav = join(dir, 'input.wav');
        await runSpeechCommand(process.env.CODEBUDDY_FFMPEG_BIN ?? 'ffmpeg', ['-nostdin', '-v', 'error', '-i', file, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wav], ctx);
        return await workers.parakeet.run('parakeet', ctx, wav);
      } finally { await rm(dir, { recursive: true, force: true }); }
    } },
    tts: {
      piper: (text, ctx) => fileSynthesis('piper', text, ctx),
      pocket: (text, ctx) => fileSynthesis('pocket', text, ctx),
      voicebox: async (text, ctx) => {
        const { renderVoiceboxWavBytes } = await import('./voicebox-tts.js');
        ctx.signal.throwIfAborted();
        const audio = await renderVoiceboxWavBytes(text, process.env, { signal: ctx.signal, timeoutMs: Math.max(1, Math.floor(ctx.remainingMs())) });
        if (!audio) throw new Error('Voicebox produced no audio');
        return wav(Buffer.from(audio));
      },
    },
    prepare: async (engine, ctx) => { await workers[engine].run(engine, ctx); },
    close: () => { workers['faster-whisper'].close(); workers.parakeet.close(); },
  };
}
