/** Isolated Lisa test instance: real sensory bridge, speech reaction, ACT, voice and player. */
import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join, resolve, basename, sep } from 'node:path';
import { mkdir, realpath } from 'node:fs/promises';
import { startSensoryBridge } from '../../src/sensory/sensory-bridge.js';
import { wireSpeechReaction, closeIdleSpeechWorkers } from '../../src/sensory/speech-reaction.js';
import { makeAgentReply } from '../../src/sensory/agent-reply.js';
import { makeVoiceReply } from '../../src/sensory/voice-loop.js';
import { duckVoicePlayback } from '../../src/sensory/voice-playback-duck.js';
import { getGlobalEventBus } from '../../src/events/event-bus.js';
import { isBenchMonitor } from '../../src/sensory/voice-playback-observer.js';

const exec = promisify(execFile);
const home = await realpath(process.env.HOME ?? '.');
const port = Number(process.env.CODEBUDDY_VOICE_BENCH_PORT);
const bridgePort = Number(process.env.CODEBUDDY_SENSORY_PORT);
if (basename(home) !== 'home' || !home.split(sep).includes('_qa')
  || ![port, bridgePort].every(p => Number.isInteger(p) && p > 5700 && p < 65536) || port === bridgePort
  || process.env.CODEBUDDY_VOICE_HOST_BENCH !== 'true'
  || !isBenchMonitor(process.env.CODEBUDDY_VOICE_MONITOR_SOURCE ?? '')
  || process.env.PULSE_SINK !== process.env.CODEBUDDY_VOICE_MONITOR_SOURCE?.replace(/\.monitor$/, '')) {
  throw new Error('Isolated QA HOME, two loopback ports >5700 and a temporary output monitor required');
}
const root = resolve(process.env.CODEBUDDY_VOICE_BENCH_WORK ?? join(home, 'work'));
await mkdir(root, { recursive: true });
const model = process.env.GROK_MODEL;
const host = process.env.OLLAMA_HOST;
if (!model || !host) throw new Error('Explicit local model and endpoint required');
process.env.CODEBUDDY_SENSORY_SPEAK_AGENT_MODEL = model;
process.env.CODEBUDDY_SENSORY_SPEAK_MODEL = model;
process.env.CODEBUDDY_SENSORY_SPEAK_BASE_URL = `${host}/v1`;
process.env.CODEBUDDY_PROVIDER = 'ollama';
process.env.CODEBUDDY_TTS_CACHE = 'false';
process.env.CODEBUDDY_SPEECH_LOG_TRANSCRIPTS = 'false';
process.env.CODEBUDDY_VOICE_TURN_LOG = 'false';
let category = 'conversation', seq = 0, active = 0, accepted = 0, completed = 0;
let starts = 0, finals = 0;
const offCapture = getGlobalEventBus().on('sensory:perception', event => {
  const metadata = event.metadata;
  if (metadata?.modality !== 'audio') return;
  if (metadata.kind === 'speech_start') starts++;
  if (metadata.kind === 'transcript_final') finals++;
});
const act = makeAgentReply({ cwd: root, permissionMode: 'plan' });
const conversation = async (text: string, signal?: AbortSignal): Promise<string> => {
  const response = await fetch(`${host}/api/chat`, { method: 'POST', signal,
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model, stream: false, think: false,
      messages: [{ role: 'system', content: 'Réponds en français en une phrase de moins de dix mots.' }, { role: 'user', content: text }],
      options: { temperature: 0, num_predict: 64, num_ctx: 4096 } }) });
  if (!response.ok) throw new Error(`Ollama ${response.status}`);
  const value = await response.json() as { message?: { content?: string } };
  return value.message?.content ?? '';
};
const voice = makeVoiceReply({ rootDir: root,
  replyFn: (text, opts) => category === 'act' ? act(text, opts) : conversation(text, opts?.signal),
  ...(process.env.CODEBUDDY_VOICE_ACT_SHORT === 'true' ? { streamFn: async function* (text, opts) {
    if (category === 'act') yield* act.stream(text, opts);
    else yield await conversation(text, opts?.signal);
  } } : {}),
  visualGrounding: async () => null,
  synth: async text => {
    const wav = join(root, `tts-${++seq}.wav`);
    await exec('espeak-ng', ['-v', 'fr+m3', '-s', '185', '-w', wav, text], { timeout: 10000 });
    return wav;
  },
});
const unwire = wireSpeechReaction({ cwd: root, debounceMs: 0,
  onHeard: async (text, context) => {
    active++; accepted++;
    const timeout = setTimeout(() => voice.interrupt(), 45000);
    try { await voice(text, context); } finally { clearTimeout(timeout); active--; completed++; }
  },
  onBargeInCandidate: () => duckVoicePlayback(true), onBargeInCancel: () => duckVoicePlayback(false),
  onBargeInStart: (_payload, id) => { duckVoicePlayback(false); voice.interrupt(id); },
  onBargeIn: (_text, id) => { duckVoicePlayback(false); voice.interrupt(id); },
});
const bridge = startSensoryBridge({ host: '127.0.0.1', port: bridgePort });
await bridge.ready;
const server = createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (req.method === 'POST' && url.pathname === '/case' && !active) {
    category = url.searchParams.get('category') === 'act' ? 'act' : 'conversation';
    accepted = completed = starts = finals = 0;
  } else if (req.method !== 'GET' || url.pathname !== '/state') { res.writeHead(409); res.end(); return; }
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ active, accepted, completed, starts, finals, monotonicNs: process.hrtime.bigint().toString() }));
});
await new Promise<void>(r => server.listen(port, '127.0.0.1', r));
const stop = async () => {
  getGlobalEventBus().off(offCapture); unwire(); voice.interrupt(); act.dispose();
  await closeIdleSpeechWorkers(); await bridge.close();
  server.close(); process.exit(0);
};
process.once('SIGTERM', () => { void stop(); });
process.once('SIGINT', () => { void stop(); });
console.log(JSON.stringify({ ready: true, port, bridgePort }));
