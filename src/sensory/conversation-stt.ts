/** Resident CPU STT: ready means a decode was consumed, with one absolute deadline per operation. */
import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { createInterface, type Interface } from 'readline';
import { filterWhisperSegments } from './conversation-detectors.js';
import {
  cbWhisperCall, ensureSttGpuPlan, reportSttGpuStatus, sttGpuPythonLines, sttGpuRequested,
  type SttGpuPlan, type SttGpuStatus,
} from '../voice/stt-gpu.js';

const CPU_MODEL = "WhisperModel(sys.argv[1], device='cpu', compute_type='int8', cpu_threads=4, num_workers=1)";

export const CONVERSATION_WHISPER_SCRIPT = `
import json, sys
import numpy as np
from faster_whisper import WhisperModel
model = ${CPU_MODEL}
# transcribe() is lazy: consuming the generator is part of readiness.
list(model.transcribe(np.zeros(16000, dtype=np.float32), language='fr', beam_size=1, vad_filter=False, condition_on_previous_text=False)[0])
print(json.dumps({'ready': True, 'verified': True}), flush=True)
for line in sys.stdin:
    try:
        req = json.loads(line)
        segments, info = model.transcribe(req['wav'], language=sys.argv[2] or None, beam_size=5, vad_filter=False, condition_on_previous_text=False, initial_prompt='Conversation en français avec Lisa. Questions courantes, calculs, oui et non.')
        print(json.dumps({'id': req['id'], 'segments': [s.text for s in segments]}), flush=True)
    except Exception as exc:
        print(json.dumps({'id': req.get('id'), 'error': str(exc)}), flush=True)
`;
/** Sans plan GPU, le script CPU historique inchangé. */
export function conversationWhisperScript(gpu: SttGpuPlan | null): string {
  if (!gpu) return CONVERSATION_WHISPER_SCRIPT;
  return CONVERSATION_WHISPER_SCRIPT
    .replace(`model = ${CPU_MODEL}`, () => [...sttGpuPythonLines(), `model = ${cbWhisperCall(gpu, 'sys.argv[1]', CPU_MODEL)}`].join('\n'))
    .replace("'verified': True}", "'verified': True, **model.status()}")
    .replace("'segments': [s.text for s in segments]}", "'segments': [s.text for s in segments], **model.status()}");
}
export function conversationBudget(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
export class ConversationStt {
  private proc?: ChildProcessWithoutNullStreams;
  private reader?: Interface;
  private ready?: Promise<void>;
  private readyResolve?: () => void;
  private readyReject?: (e: Error) => void;
  private pending?: { id: string; resolve: (s: string) => void; reject: (e: Error) => void };
  private sequence = 0;
  private stderr = '';
  private async within<T>(operation: () => Promise<T>, timeoutMs: number, signal?: AbortSignal): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancel: (() => void) | undefined;
    try {
      return await Promise.race([
        new Promise<never>((_, reject) => {
          const fail = (reason: string) => { const error = new Error(reason); this.close(error); reject(error); };
          timer = setTimeout(() => fail(`STT deadline exceeded (${timeoutMs}ms)`), timeoutMs);
          cancel = () => fail('STT interrupted');
          if (signal?.aborted) cancel(); else signal?.addEventListener('abort', cancel, { once: true });
        }),
        Promise.resolve().then(() => { if (signal?.aborted) throw new Error('STT interrupted'); return operation(); }),
      ]);
    } finally {
      clearTimeout(timer);
      if (cancel) signal?.removeEventListener('abort', cancel);
    }
  }
  private start(): Promise<void> {
    if (this.ready) return this.ready;
    this.ready = new Promise((resolve, reject) => { this.readyResolve = resolve; this.readyReject = reject; });
    const ready = this.ready;
    const python = process.env.CODEBUDDY_SPEECH_PYTHON || 'python3';
    if (!sttGpuRequested()) this.launch(python, null);
    else {
      // Une fermeture pendant l'admission remplace `ready` : rien ne doit alors être lancé.
      void ensureSttGpuPlan(python)
        .then(gpu => { if (this.ready === ready) this.launch(gpu?.python ?? python, gpu); })
        .catch((error: unknown) => this.close(error instanceof Error ? error : new Error(String(error))));
    }
    return ready;
  }
  private launch(python: string, gpu: SttGpuPlan | null): void {
    const proc = spawn(python, ['-u', '-c', conversationWhisperScript(gpu),
      process.env.CODEBUDDY_SPEECH_MODEL || 'small', process.env.CODEBUDDY_SPEECH_LANG || 'fr'], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = proc;
    const reader = createInterface({ input: proc.stdout }); this.reader = reader;
    reader.on('line', (line: string) => {
      if (this.proc !== proc) return;
      let msg: SttGpuStatus & { ready?: boolean; verified?: boolean; id?: string; segments?: string[]; text?: string; error?: string };
      try { msg = JSON.parse(line); } catch { return; }
      if (gpu) reportSttGpuStatus(msg);
      if (msg.ready && msg.verified) { this.readyResolve?.(); return; }
      if (!this.pending || msg.id !== this.pending.id) return;
      const pending = this.pending; this.pending = undefined;
      if (msg.error) pending.reject(new Error(`STT: ${msg.error}`));
      else if (Array.isArray(msg.segments) && msg.segments.every(s => typeof s === 'string')) pending.resolve(filterWhisperSegments(msg.segments));
      else if (typeof msg.text === 'string') pending.resolve(filterWhisperSegments([msg.text]));
      else pending.reject(new Error('Invalid STT response'));
    });
    proc.stderr.on('data', d => { this.stderr = (this.stderr + String(d)).slice(-1500); });
    proc.stdin.on('error', e => this.close(e));
    proc.on('error', e => { if (this.proc === proc) this.close(e); });
    proc.on('close', code => { if (this.proc === proc) this.close(new Error(`STT exited (${code}): ${this.stderr}`)); });
  }
  prepare(timeoutMs = conversationBudget('CODEBUDDY_CONVERSATION_READY_TIMEOUT_MS', 120_000), signal?: AbortSignal): Promise<void> {
    return this.within(() => this.start(), timeoutMs, signal);
  }
  transcribe(wav: string, signal?: AbortSignal): Promise<string> {
    return this.within(async () => {
      if (signal?.aborted) throw new Error('STT interrupted');
      await this.start();
      if (this.pending) throw new Error('Concurrent STT request rejected');
      const id = `conversation-${++this.sequence}`;
      return new Promise<string>((resolve, reject) => {
        this.pending = { id, resolve, reject };
        try { this.proc!.stdin.write(`${JSON.stringify({ id, wav })}\n`); }
        catch (error) { this.close(error instanceof Error ? error : new Error(String(error))); }
      });
    }, conversationBudget('CODEBUDDY_CONVERSATION_STT_TIMEOUT_MS', 15_000), signal);
  }
  close(error = new Error('STT closed')): void {
    const proc = this.proc; this.proc = undefined;
    this.readyReject?.(error); this.pending?.reject(error);
    this.ready = undefined; this.pending = undefined; this.readyResolve = undefined; this.readyReject = undefined;
    this.reader?.close(); this.reader = undefined;
    proc?.stdin.destroy(); proc?.kill();
  }
}
let residentStt: ConversationStt | undefined;
export function getConversationStt(): ConversationStt { return residentStt ??= new ConversationStt(); }
