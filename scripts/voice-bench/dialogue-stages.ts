/** Ten synthetic French inputs through the resident STT/reaction/voice path.
 * A private, hardware-free PipeWire graph observes the first returned monitor signal.
 * No model download, public service, microphone, agent action or speech fallback.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { basename, join, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { getGlobalEventBus } from '../../src/events/event-bus.js';
import { wireSpeechReaction, closeIdleSpeechWorkers } from '../../src/sensory/speech-reaction.js';
import { makeVoiceReply, streamCompanionReply } from '../../src/sensory/voice-loop.js';
import { traceVoiceLatency, withVoiceLatencyScope } from '../../src/sensory/voice-latency.js';
import { _resetVoiceActivityForTests } from '../../src/sensory/voice-activity.js';
import { synthesizeElevenLabsWav } from '../../src/voice/local-tts.js';
import { summarizeDialogueStages, pcm16Signal } from './stage-metrics.js';
import { PrivatePipewirePlayer } from './private-pipewire.js';

const exec = promisify(execFile);
const phrases = [
  'Lisa, raconte une petite histoire de jardin.',
  'Lisa, propose une promenade tranquille.',
  'Lisa, imagine un chat dans une cuisine.',
  'Lisa, décris une belle journée de printemps.',
  'Lisa, propose une activité calme pour ce soir.',
  'Lisa, invente un nom pour une petite tortue.',
  'Lisa, parle de la couleur du ciel.',
  'Lisa, imagine une fleur sur le balcon.',
  'Lisa, propose une chanson pour se détendre.',
  'Lisa, raconte une courte histoire de bateau.',
];
const { values } = parseArgs({ options: {
  output: { type: 'string' }, tts: { type: 'string', default: 'espeak' },
  audio: { type: 'string', default: 'private-pipewire' },
} });
if (!values.output || !['espeak', 'elevenlabs'].includes(values.tts!) || !['private-pipewire', 'none'].includes(values.audio!)) {
  throw new Error('dialogue-stages.ts --output NEW_DIR --tts espeak|elevenlabs [--audio private-pipewire|none]');
}
const home = await realpath(process.env.HOME ?? '.');
if (basename(home) !== 'home' || !home.split(sep).includes('_qa')) throw new Error('Isolated _qa/.../home required');
if (!process.env.CODEBUDDY_SENSORY_SPEAK_MODEL || !process.env.CODEBUDDY_SENSORY_SPEAK_BASE_URL) {
  throw new Error('Explicit already-configured voice model and base URL required');
}
if (values.tts === 'elevenlabs' && (!process.env.ELEVENLABS_API_KEY || !process.env.CODEBUDDY_TTS_VOICE?.startsWith('elevenlabs:'))) {
  throw new Error('ElevenLabs must already be configured');
}
const root = resolve(values.output);
await mkdir(root, { recursive: false });
const work = join(root, 'work'); await mkdir(work);
Object.assign(process.env, {
  CODEBUDDY_VOICE_LATENCY: 'true', CODEBUDDY_VOICE_LATENCY_JSONL: join(root, 'events.jsonl'),
  CODEBUDDY_VOICE_TURN_LOG: 'false', CODEBUDDY_SPEECH_LOG_TRANSCRIPTS: 'false',
  CODEBUDDY_TTS_CACHE: 'false', CODEBUDDY_PROVIDER_FALLBACK: 'false',
  CODEBUDDY_LLM_FAILOVER: 'false', CODEBUDDY_SPEECH_FALLBACK: 'false',
  CODEBUDDY_SENSORY_FAST_REPLIES: 'false', CODEBUDDY_VOICE_BACKCHANNEL: 'false',
  CODEBUDDY_SENSORY_REPAIR: 'false', CODEBUDDY_SENSORY_BACKCHANNEL: 'false', CODEBUDDY_VOICE_CONTRACT: 'false',
  CODEBUDDY_SPEECH_WORKER_READY_TIMEOUT_MS: process.env.CODEBUDDY_SPEECH_WORKER_READY_TIMEOUT_MS || '60000',
  CODEBUDDY_VOICE_MAX_TOKENS: '96', CODEBUDDY_VOICE_SENTENCE_CAP: '1',
  HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', UV_OFFLINE: 'true', PIP_NO_INDEX: '1',
});
delete process.env.CODEBUDDY_SENSORY_SPEAK_FACT_MODEL;
const config = {
  version: 2, generatedAt: new Date().toISOString(), cases: phrases.length,
  input: 'espeak_fr_f3_PCM16_16kHz_no_personal_voice',
  capture: 'file_replay_with_420ms_endpoint_reference_NOT_live_VAD_or_AEC',
  output: values.audio === 'private-pipewire' ? 'private_PipeWire_software_loopback_NOT_DAC' : 'no_playback',
  soundBoundary: values.audio === 'private-pipewire' ? 'software_loopback' : null,
  sttFailureRecovery: 'explicit_onSpeechError_returns_false_no_speech_launcher',
  workerReadyTimeoutMs: Number(process.env.CODEBUDDY_SPEECH_WORKER_READY_TIMEOUT_MS),
  generation: 'production_stream_collected_to_one_buffered_reply_not_sentence_pipeline',
  synthesisText: 'one_line_normalized_and_capped_at_180_characters',
  maxTokens: 96,
  stt: process.env.CODEBUDDY_SPEECH_ENGINE ?? 'faster-whisper',
  model: process.env.CODEBUDDY_SENSORY_SPEAK_MODEL, tts: values.tts,
  cold: 'first_case_includes_worker_and_model_initialization_no_warmup',
};
await writeFile(join(root, 'config.json'), JSON.stringify(config, null, 2), { flag: 'wx' });
// Generation is outside the timed interval. Keep the real trailing silence in the WAV;
// the reference is its last nonzero sample, not its container duration.
const inputs: Array<{ file: string; durationMs: number; lastSignalMs: number }> = [];
for (const [i, phrase] of phrases.entries()) {
  const raw = join(work, `source-${i}.wav`), file = join(work, `input-${i}.wav`);
  await exec('espeak-ng', ['-v', 'fr+f3', '-s', '175', '-w', raw, phrase], { timeout: 10_000 });
  await exec('ffmpeg', ['-v', 'error', '-i', raw, '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', file], { timeout: 10_000 });
  const signal = pcm16Signal(await readFile(file));
  inputs.push({ file, durationMs: signal.durationMs, lastSignalMs: signal.lastSignalMs });
}
let renders = 0;
let release: (() => void) | undefined;
let pcmReadyAt: number | undefined;
let textAt: number | undefined;
let firstDeltaAt: number | undefined;
let playerCalledAt: number | undefined;
let firstSoundAt: number | undefined;
let sttFailed = false;
let audio: PrivatePipewirePlayer | undefined;
let activeVoice: Promise<void> | undefined;
let activeTurnId: string | undefined;
const voice = makeVoiceReply({
  rootDir: work, avatarEnabled: false, visualGrounding: async () => null,
  // Production streaming provider/parser, collected into ONE synthesis per case.
  // This deliberately isolates buffered TTS; production may pipeline sentences.
  replyFn: async (heard, opts) => {
    let reply = '';
    for await (const delta of streamCompanionReply(heard, [], {
      ...opts, onReplyTimingPhase: phase => {
        if (phase === 'provider_first_delta') firstDeltaAt ??= performance.now();
        opts?.onReplyTimingPhase?.(phase);
      },
    })) reply += delta;
    return reply;
  },
  synth: async (text, opts) => {
    if (++renders > 10) throw new Error('Ten-render cap');
    const file = join(work, `reply-${renders}.wav`);
    const line = text.replace(/\s+/g, ' ').slice(0, 180);
    if (values.tts === 'elevenlabs') {
      if (!await synthesizeElevenLabsWav(line, file, process.env, 20_000, opts?.signal)) throw new Error('TTS unavailable');
    } else {
      await exec('espeak-ng', ['-v', 'fr+m3', '-s', '185', '-w', file, line], { timeout: 10_000 });
    }
    pcm16Signal(await readFile(file));
    pcmReadyAt ??= performance.now(); // synthesized signal is ready before the player is called
    return file;
  },
  play: async (file, opts) => {
    playerCalledAt ??= performance.now();
    const playbackTurnId = activeTurnId;
    return audio ? audio.play(file, { ...opts, onPlaybackObserved: boundary => {
      firstSoundAt ??= performance.now(); // first nonzero signal received from the private monitor
      opts?.onPlaybackObserved?.(boundary);
    }, onPlaybackStoppedObserved: boundary => {
      traceVoiceLatency('playback_stopped_observed', { turnId: playbackTurnId, boundary });
    } }) : false;
  },
});
const unwire = wireSpeechReaction({
  cwd: work, debounceMs: 0,
  // The production default recovery can launch a local TTS installer/server.
  // This explicit hook owns every failure, including a worker readiness timeout.
  onSpeechError: () => { sttFailed = true; release?.(); return false; },
  onHeard: async (text, context) => {
    textAt = performance.now();
    activeTurnId = context?.turnId;
    activeVoice = voice(text, context);
    try { await activeVoice; } finally { release?.(); }
  },
});
const rows: Array<Record<string, unknown>> = [];
let interrupted = false;
const stop = () => { interrupted = true; voice.interrupt(); release?.(); };
process.once('SIGINT', stop); process.once('SIGTERM', stop);
try {
  if (values.audio === 'private-pipewire') audio = await PrivatePipewirePlayer.start(join(root, 'audio'));
  for (const [i, input] of inputs.entries()) {
    if (interrupted) break;
    await withVoiceLatencyScope({ caseId: `fr-${i + 1}`, pass: 1, variant: 'before', category: 'conversation' }, async () => {
      _resetVoiceActivityForTests();
      pcmReadyAt = undefined; textAt = undefined; firstDeltaAt = undefined;
      playerCalledAt = undefined; firstSoundAt = undefined; sttFailed = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const endReference = performance.now();
      traceVoiceLatency('last_phoneme_reference', { atMs: endReference });
      // Virtual endpoint boundary; the live Rust gate is NOT executed here.
      await new Promise<void>(r => setTimeout(r, 420));
      traceVoiceLatency('capture_endpoint');
      let timedOut = false;
      const finished = new Promise<void>(r => {
        release = r;
        timer = setTimeout(() => { timedOut = true; voice.interrupt(); r(); }, 90_000);
      });
      getGlobalEventBus().emit('sensory:perception', {
        source: 'dialogue-stages-bench', metadata: { modality: 'audio', kind: 'speech_end',
          payload: { wav: input.file, ms: input.durationMs, endpointMs: 420 } },
      });
      await finished;
      clearTimeout(timer); release = undefined;
      const ok = !interrupted && !sttFailed && !timedOut && voice.lastTiming?.mode !== 'failed'
        && pcmReadyAt !== undefined && firstDeltaAt !== undefined && (!audio || firstSoundAt !== undefined);
      rows.push({ id: i + 1, cold: i === 0, ok, timedOut, sttFailed, interrupted,
        inputDurationMs: input.durationMs, inputLastSignalMs: input.lastSignalMs,
        phraseEndToTextMs: textAt === undefined ? null : textAt - endReference,
        textToFirstDeltaMs: firstDeltaAt === undefined || textAt === undefined ? null : firstDeltaAt - textAt,
        firstDeltaToPcmReadyMs: firstDeltaAt === undefined || pcmReadyAt === undefined ? null : pcmReadyAt - firstDeltaAt,
        firstDeltaToPlayerCallMs: firstDeltaAt === undefined || playerCalledAt === undefined ? null : playerCalledAt - firstDeltaAt,
        firstDeltaToSoundMs: firstDeltaAt === undefined || firstSoundAt === undefined ? null : firstSoundAt - firstDeltaAt,
        soundBoundary: firstSoundAt === undefined ? null : 'software_loopback',
        timestamps: { endReference, textAt, firstDeltaAt, pcmReadyAt, playerCalledAt, firstSoundAt },
      });
      traceVoiceLatency('case_end', { ok });
      await writeFile(join(root, 'results.json'), JSON.stringify(rows, null, 2));
      console.log(JSON.stringify({ case: i + 1, ok, timedOut }));
      if (timedOut) throw new Error('Run stopped after timeout; no overlapping next case');
    });
    if (sttFailed || interrupted) break;
  }
} finally {
  unwire(); voice.interrupt();
  try { await activeVoice; await closeIdleSpeechWorkers(); }
  finally {
    await audio?.close();
    process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
  }
  await writeFile(join(root, 'summary.json'), JSON.stringify({ config, renders, ...summarizeDialogueStages(rows) }, null, 2), { flag: 'wx' });
}
// The application imports maintenance singletons; the bench owns no remaining work.
process.exit(rows.length === 10 && rows.every(row => row.ok) ? 0 : 1);
