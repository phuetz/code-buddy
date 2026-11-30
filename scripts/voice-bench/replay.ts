/** File-driven software bench. Acoustic boundaries are corpus references, NOT the Rust VAD.
 * Real STT, voice reaction, model, TTS; PCM consumption is never labelled played audio.
 * Run with --pcm-consumer explicitly until a hardware/loopback observer is supplied.
 */
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, writeFile, unlink, realpath } from 'node:fs/promises';
import { resolve, join, sep, basename } from 'node:path';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { getGlobalEventBus } from '../../src/events/event-bus.js';
import { wireSpeechReaction, transcribeWav, transcribeWavWithMetadata, normalizeSpeechTranscript, closeIdleSpeechWorkers } from '../../src/sensory/speech-reaction.js';
import { makeVoiceReply, type VoiceStepOptions } from '../../src/sensory/voice-loop.js';
import { makeAgentReply } from '../../src/sensory/agent-reply.js';
import { traceVoiceLatency, withVoiceLatencyScope } from '../../src/sensory/voice-latency.js';
import { _resetVoiceActivityForTests } from '../../src/sensory/voice-activity.js';

const exec = promisify(execFile);
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, Math.max(0, ms)));
interface Case {
  id: number; file: string; category: 'conversation' | 'act'; scenario: string;
  speech_start_ms: number; last_phoneme_ms: number;
  pause_start_ms?: number; pause_end_ms?: number;
  human_reference_file?: string;
}
const { values } = parseArgs({ options: {
  corpus: { type: 'string' }, output: { type: 'string' }, passes: { type: 'string', default: '3' },
  start: { type: 'string', default: '1' }, limit: { type: 'string', default: '30' }, 'pcm-consumer': { type: 'boolean' },
  'single-endpoint': { type: 'boolean' }, 'endpoint-both': { type: 'boolean' }, 'act-short': { type: 'boolean' },
  'act-mode': { type: 'string', default: 'agent-plan' },
} });
if (!values.corpus || !values.output || !values['pcm-consumer']) {
  throw new Error('Usage: replay.ts --corpus DIR --output NEW_DIR --pcm-consumer [--passes 3]');
}
const root = resolve(values.output);
const isolatedHome = await realpath(process.env.HOME ?? '.');
if (basename(isolatedHome) !== 'home' || !isolatedHome.split(sep).includes('_qa')) {
  throw new Error('An isolated HOME under a _qa directory is required');
}
const passes = Number(values.passes), limit = Number(values.limit), startCase = Number(values.start);
if (!Number.isInteger(startCase) || startCase < 1 || startCase > 30 || !Number.isInteger(passes) || passes < 1 || passes > 10 || !Number.isInteger(limit) || limit < 1 || limit > 30) {
  throw new Error('Invalid pass/case count');
}
if (!['agent-plan', 'llm-only'].includes(values['act-mode']!)) throw new Error('Invalid ACT mode');
await mkdir(root, { recursive: false });
await mkdir(join(root, 'work'));
process.env.CODEBUDDY_VOICE_LATENCY = 'true';
process.env.CODEBUDDY_VOICE_LATENCY_JSONL = join(root, 'events.jsonl');
process.env.CODEBUDDY_VOICE_TURN_LOG = 'false';
process.env.CODEBUDDY_SPEECH_LOG_TRANSCRIPTS = 'false';
process.env.CODEBUDDY_TTS_CACHE = 'false';
process.env.CODEBUDDY_SPEECH_ENGINE = 'faster-whisper';
const cases: Case[] = (await readFile(join(resolve(values.corpus), 'manifest.jsonl'), 'utf8'))
  .trim().split('\n').map(line => JSON.parse(line)).slice(startCase - 1, startCase - 1 + limit);
if (!cases.length || cases.some(item => !Number.isInteger(item.id) || !['conversation', 'act'].includes(item.category)
  || [item.file, item.human_reference_file].some(file => file !== undefined && basename(file) !== file))) {
  throw new Error('Invalid corpus manifest');
}
const config = {
  schema: 1, passes, cases: cases.length, actMode: values['act-mode'],
  singleEndpointBoth: Boolean(values['endpoint-both']), actShortAfter: Boolean(values['act-short']),
  input: 'corpus_reference_boundaries_420ms_not_live_VAD',
  output: 'ffmpeg_realtime_first_200ms_pcm_consumer_not_playback',
  stt: process.env.CODEBUDDY_SPEECH_MODEL ?? 'base',
  model: process.env.GROK_MODEL,
  holdBefore: values['endpoint-both'] ? 'single_endpoint_and_pending_starts' : 'legacy_900ms',
  holdAfter: values['endpoint-both'] || values['single-endpoint'] ? 'single_endpoint_and_pending_starts' : 'total_900ms_and_continuation_guard',
  overlap: 'isolated_human_reference_no_AEC', coldWarm: 'STT and conversation model warmups excluded; ACT initialization included',
};
await writeFile(join(root, 'config.json'), JSON.stringify(config, null, 2), { flag: 'wx' });
let synthSequence = 0;
let pcmSequence = 0;
let currentCategory: Case['category'] = 'conversation';
const model = process.env.GROK_MODEL;
const host = process.env.OLLAMA_HOST;
if (!model || !host) throw new Error('Set GROK_MODEL and OLLAMA_HOST explicitly');
process.env.CODEBUDDY_SENSORY_SPEAK_MODEL = model;
process.env.CODEBUDDY_SENSORY_SPEAK_AGENT_MODEL = model;
process.env.CODEBUDDY_SENSORY_SPEAK_BASE_URL = `${host}/v1`;
process.env.CODEBUDDY_PROVIDER = 'ollama';
process.env.CODEBUDDY_MAX_TOKENS = '96';

// The transport is real, text exists only in memory. One short answer bounds bench duration.
async function llmReply(text: string, opts?: VoiceStepOptions): Promise<string> {
  const response = await fetch(`${host}/api/chat`, {
    method: 'POST', signal: AbortSignal.any([AbortSignal.timeout(30_000), ...(opts?.signal ? [opts.signal] : [])]),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, stream: true, think: false, options: { temperature: 0, num_predict: 48, num_ctx: 4096 },
      messages: [{ role: 'system', content: currentCategory === 'act'
        ? 'Banc sans outils : décris en une phrase de moins de dix mots la demande reçue. Ne prétends pas agir.'
        : 'Réponds en français, en une phrase de moins de dix mots.' }, { role: 'user', content: text }] }),
  });
  if (!response.ok || !response.body) throw new Error(`LLM HTTP ${response.status}`);
  let pending = '', result = '', first = true;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  try {
    while (true) {
      const { value, done } = await reader.read();
      pending += decoder.decode(value, { stream: !done });
      if (done) pending += '\n';
      const lines = pending.split('\n'); pending = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.trim()) continue;
        const record = JSON.parse(line) as { message?: { content?: string }; error?: string };
        if (record.error) throw new Error('LLM stream failed');
        const delta = record.message?.content ?? '';
        if (delta && first) { first = false; opts?.onReplyTimingPhase?.('provider_first_delta'); }
        result += delta;
      }
      if (done) break;
    }
  } finally { reader.releaseLock(); }
  if (!result.trim()) throw new Error('LLM empty');
  return result;
}
async function consume(wav: string): Promise<boolean> {
  const child = spawn('ffmpeg', ['-nostdin', '-v', 'error', '-re', '-i', wav, '-ar', '16000', '-ac', '1', '-t', '0.2', '-f', 's16le', 'pipe:1'], { stdio: ['ignore', 'pipe', 'pipe'] });
  let bytes = 0, nonzero = false;
  const timeout = setTimeout(() => child.kill('SIGKILL'), 30_000);
  child.stdout.on('data', (chunk: Buffer) => {
    bytes += chunk.length;
    if (!nonzero && chunk.some(byte => byte !== 0)) {
      nonzero = true;
      traceVoiceLatency('pcm_consumed');
    }
  });
  child.stderr.resume();
  try {
    await new Promise<void>((accept, reject) => {
      child.once('error', reject);
      child.once('close', code => code === 0 ? accept() : reject(new Error(`PCM consumer ${code}`)));
    });
    if (!bytes || !nonzero) throw new Error('Empty PCM');
    pcmSequence++;
    return false; // No device observation: MUST NOT claim that Lisa spoke.
  } finally { clearTimeout(timeout); }
}
const act = makeAgentReply({ cwd: join(root, 'work'), permissionMode: 'plan' });
const createVoice = (shortAct: boolean) => makeVoiceReply({
  ...(shortAct ? { streamFn: async function* (text: string, opts?: VoiceStepOptions) {
    if (currentCategory === 'act' && values['act-mode'] === 'agent-plan') yield* act.stream(text, opts);
    else yield await llmReply(text, opts);
  } } : {}),
  rootDir: join(root, 'work'), avatarEnabled: false,
  replyFn: (text, opts) => currentCategory === 'act' && values['act-mode'] === 'agent-plan' ? act(text, opts) : llmReply(text, opts),
  visualGrounding: async () => null,
  synth: async text => {
    const file = join(root, 'work', `tts-${++synthSequence}.wav`);
    await exec('espeak-ng', ['-v', 'fr+m3', '-s', '185', '-w', file, text], { timeout: 10_000 });
    return file;
  },
  play: consume,
});
let voice = createVoice(false);
const emit = (kind: string, payload: Record<string, unknown> = {}) => getGlobalEventBus().emit('sensory:perception', {
  source: 'voice-bench', metadata: { modality: 'audio', kind, payload },
});
const results: Array<Record<string, unknown>> = [];
try {
  // A real decode warms the resident recognizer; not part of the measured cohort.
  await transcribeWav(join(resolve(values.corpus), cases[0]!.file), 'faster-whisper');
  await llmReply('Bonjour.');
  for (let pass = 1; pass <= passes; pass++) {
    // Alternate order to reduce a systematic cold-cache advantage.
    for (const variant of (pass % 2 ? ['before', 'after'] : ['after', 'before']) as Array<'before' | 'after'>) {
      process.env.CODEBUDDY_VOICE_ACT_SHORT = values['act-short'] && variant === 'after' ? 'true' : 'false';
      for (const item of cases) {
        // Vary only ACT. Streaming a conversation into a deliberately unplayed
        // PCM consumer would invoke its legacy blocking fallback a second time.
        voice = createVoice(process.env.CODEBUDDY_VOICE_ACT_SHORT === 'true' && item.category === 'act');
        await withVoiceLatencyScope({ caseId: `tour-${item.id}`, pass, variant, category: item.category }, async () => {
          currentCategory = item.category;
          _resetVoiceActivityForTests();
          const jobs: Promise<unknown>[] = [];
          let accepted = 0, decoded = 0, errors = 0, early = 0, lastActionDone = 0;
          const pcmBefore = pcmSequence;
          const recognizedParts: string[] = [], heardParts: string[] = [];
          const sttOutcomes: Array<{ rawEmpty: boolean; normalizedEmpty: boolean; filteredReason: string | null }> = [];
          const env = { ...process.env, CODEBUDDY_SENSORY_TURN_HEURISTIC: variant === 'after' ? 'true' : 'false',
            CODEBUDDY_SENSORY_HOLD_CONTINUATION: variant === 'after' ? 'true' : 'false',
            CODEBUDDY_VOICE_SINGLE_ENDPOINT: values['endpoint-both'] || (values['single-endpoint'] && variant === 'after') ? 'true' : 'false' };
          const unwire = wireSpeechReaction({ cwd: join(root, 'work'), env, debounceMs: 0,
            onHeard: async (text, context) => {
              accepted++; heardParts.push(text); if (performance.now() < started + item.last_phoneme_ms) early++;
              const job = voice(text, context); jobs.push(job);
              const deadline = setTimeout(() => { errors++; voice.interrupt(); }, 45_000);
              try { await job; } finally { clearTimeout(deadline); lastActionDone = performance.now(); }
            },
            getResponseTiming: () => voice.lastTiming,
          });
          const segments = item.pause_start_ms !== undefined
            ? [[item.speech_start_ms, item.pause_start_ms], [item.pause_end_ms!, item.last_phoneme_ms]]
            : [[item.speech_start_ms, item.last_phoneme_ms]];
          let started = 0;
          try {
          const source = join(resolve(values.corpus!), item.human_reference_file ?? item.file);
          const scheduled: Array<{ at: number; run: () => void }> = [];
          for (let index = 0; index < segments.length; index++) {
            const [start, end] = segments[index] as [number, number];
            const file = join(root, 'work', `input-${item.id}-${index}.wav`);
            await exec('ffmpeg', ['-nostdin', '-v', 'error', '-y', '-i', source, '-ss', String(Math.max(0, start - 100) / 1000),
              '-t', String((end - start + 200) / 1000), '-ar', '16000', '-ac', '1', file]);
            scheduled.push({ at: start, run: () => { emit('speech_start'); } });
            scheduled.push({ at: end, run: () => { traceVoiceLatency('last_phoneme_reference', { atMs: started + end }); } });
            scheduled.push({ at: end + 420, run: () => {
              traceVoiceLatency('capture_endpoint');
              const decodeStarted = performance.now();
              const job = transcribeWavWithMetadata(file, 'faster-whisper').then(outcome => {
                const normalized = normalizeSpeechTranscript(outcome.text);
                const text = normalized.text;
                sttOutcomes.push({ rawEmpty: !outcome.text.trim(), normalizedEmpty: !text, filteredReason: normalized.filteredReason ?? null });
                decoded++; recognizedParts.push(text); emit('transcript_final', { text, endpointWaitMs: 420, decodeMs: performance.now() - decodeStarted, sttEngine: 'faster-whisper', sttLanguage: 'fr' });
              }).catch(() => { errors++; }).finally(() => unlink(file));
              jobs.push(job);
            } });
          }
            started = performance.now();
            for (const event of scheduled.sort((a, b) => a.at - b.at)) {
              await sleep(started + event.at - performance.now()); event.run();
            }
            // Wait for actual decodes, release timers, replies and their PCM children.
            let seen = 0;
            do {
              seen = jobs.length; await Promise.allSettled(jobs); await sleep(1_050);
            } while (jobs.length !== seen);
            // The bounded continuation watchdog may still own a fragment after a lost final.
            if (accepted === 0 && decoded > 0) {
              await sleep(20_100); await Promise.allSettled(jobs);
            }
          } finally { unwire(); }
          const result = { caseId: `tour-${item.id}`, pass, variant, category: item.category, scenario: item.scenario,
            accepted, decoded, sttOutcomes, expectedSegments: segments.length, early, errors,
            retained: accepted === 1 && decoded === segments.length && early === 0 && errors === 0
              && recognizedParts.every(text => text.trim().length > 0)
              && heardParts[0] === recognizedParts.join(' ').replace(/\s+/g, ' ').trim(),
            outputCount: pcmSequence - pcmBefore,
            played: false, lastActionDone, durationMs: performance.now() - started };
          results.push(result);
          traceVoiceLatency('case_end', { ok: result.retained });
          await writeFile(join(root, 'results.json'), JSON.stringify(results, null, 2));
          console.log(`${variant} passage=${pass} tour=${item.id} STT=${decoded}/${segments.length} réponses=${accepted} précoces=${early} erreurs=${errors}`);
        });
      }
    }
  }
} finally {
  act.dispose(); await closeIdleSpeechWorkers();
}
console.log(`${results.length} cas terminés ; sortie PCM uniquement, aucun échantillon attesté au périphérique.`);

// Embedded agent singletons own maintenance intervals; this CLI owns and closes its workers above.
process.exit(0);
