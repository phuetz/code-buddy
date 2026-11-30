/** Explicit, minimal profile for buddy server + ear.py. No tools, actions or paid synthesis. */
import { spawn } from 'child_process';
import { mkdir, writeFile, unlink, copyFile, readFile, rename } from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { randomUUID } from 'crypto';
import { setTimeout as delay } from 'timers/promises';
import { getGlobalEventBus } from '../events/event-bus.js';
import { logger } from '../utils/logger.js';
import { getVoiceLibrary } from './elevenlabs-library.js';
import { getConversationStt, conversationBudget } from './conversation-stt.js';
import { pcmWav, CONVERSATION_BLOCK_BYTES } from './conversation-detectors.js';
import { ConversationSession } from './conversation-session.js';
import { conversationReply } from './conversation-reply.js';
import { createPeerChatClientFromEnv } from '../fleet/peer-chat-client-factory.js';
import type { CodeBuddyMessage } from '../codebuddy/client.js';

async function run(command: string, args: string[], signal: AbortSignal, text?: string): Promise<void> {
  if (signal.aborted) throw new Error('Conversation interrupted');
  await new Promise<void>((resolve, reject) => {
    const proc = spawn(command, args, { stdio: ['pipe', 'ignore', 'pipe'] });
    let stderr = '';
    const cancel = () => proc.kill('SIGKILL');
    signal.addEventListener('abort', cancel, { once: true });
    proc.stderr.on('data', d => { stderr = (stderr + String(d)).slice(-1000); });
    proc.stdin.on('error', () => {});
    proc.on('error', error => { signal.removeEventListener('abort', cancel); reject(error); });
    proc.on('close', code => {
      signal.removeEventListener('abort', cancel);
      if (code === 0 && !signal.aborted) resolve();
      else reject(new Error(`${command} failed (${code}): ${stderr}`));
    });
    proc.stdin.end(text ? `${text}\n` : undefined);
  });
}
export async function startResidentConversation(): Promise<{ ready: Promise<void>; stop: () => void }> {
  const root = path.join(os.homedir(), '.codebuddy', 'conversation');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const common = process.env.CODEBUDDY_VOICE_CONTRACT === 'true'
    ? await import('../voice/speech-service.js') : undefined;
  const stt = common ? {
    prepare: (timeoutMs?: number, signal?: AbortSignal) => common.getSpeechService().prepare({ timeoutMs: timeoutMs ?? conversationBudget('CODEBUDDY_CONVERSATION_READY_TIMEOUT_MS', 120_000), signal }),
    transcribe: async (wav: string, signal?: AbortSignal) => (await common.getSpeechService().transcribe(wav, { signal })).text,
    close: () => common.getSpeechService().close(),
  } : getConversationStt();
  const client = createPeerChatClientFromEnv();
  if (!client) throw new Error('Conversation requires a configured language model');
  const voice = process.env.CODEBUDDY_TTS_VOICE;
  if (!voice) throw new Error('Conversation requires CODEBUDDY_TTS_VOICE (Piper model path)');
  const history: CodeBuddyMessage[] = [];
  const remove = async (wav: string) => { await unlink(wav).catch(() => {}); };
  const piper = async (text: string, signal: AbortSignal): Promise<string> => {
    if (common) return (await common.renderSpeechFile(text, { signal })).outputPath;
    const wav = path.join(root, `tts-${randomUUID()}.wav`);
    try {
      await run(process.env.CODEBUDDY_PIPER_BIN || 'piper', ['--model', voice, '--output_file', wav],
        AbortSignal.any([signal, AbortSignal.timeout(conversationBudget('CODEBUDDY_CONVERSATION_TTS_TIMEOUT_MS', 10_000))]), text);
      const data = await readFile(wav);
      if (data.length < 44 || data.toString('ascii', 0, 4) !== 'RIFF') throw new Error('Piper produced no WAV');
      return wav;
    } catch (error) { await remove(wav); throw error; }
  };
  let captureNumber = 0;
  logger.info('[conversation] starting: verified STT + Piper required before ready');
  const session = new ConversationSession({
    prepare: async signal => {
      const startup = AbortSignal.any([signal, AbortSignal.timeout(conversationBudget('CODEBUDDY_CONVERSATION_READY_TIMEOUT_MS', 120_000))]);
      await stt.prepare(undefined, startup);
      // Load and verify the conversational model before the ready cue. A cold
      // local model can consume most of a turn's budget just loading weights.
      await conversationReply(client.client, [
        { role: 'system', content: 'Tu es Lisa. Réponds brièvement en français.' },
        { role: 'user', content: 'Réponds simplement : prête.' },
      ], startup);
      logger.info('[conversation] model-verified');
      const probe = await piper('Prête.', startup);
      await remove(probe);
    },
    transcribe: async (pcm, signal) => {
      const wav = path.join(root, `input-${randomUUID()}.wav`);
      try {
        await writeFile(wav, pcmWav(pcm), { mode: 0o600 });
        const trace = process.env.CODEBUDDY_CONVERSATION_TRACE_DIR;
        if (trace) {
          await mkdir(trace, { recursive: true, mode: 0o700 });
          await copyFile(wav, path.join(trace, `turn-${++captureNumber}.wav`));
        }
        return await stt.transcribe(wav, signal);
      }
      finally { await remove(wav); }
    },
    think: async (text, signal) => {
      const messages: CodeBuddyMessage[] = [
        { role: 'system', content: 'Tu es Lisa. Tu converses en français, naturellement, en une ou deux phrases brèves. Réponds directement à la question. Aucun outil ni action. Ne joue pas le rôle de ton interlocuteur. La transcription orale peut fusionner des mots ou écrire un homophone. Rétablis mentalement la forme française la plus plausible selon le contexte avant de répondre. Les pauses et la ponctuation STT ne changent pas la question. Pour un calcul, réponds seulement par le résultat.' },
        ...history.slice(-20), { role: 'user', content: text },
      ];
      const reply = await conversationReply(client.client, messages,
        AbortSignal.any([signal, AbortSignal.timeout(conversationBudget('CODEBUDDY_CONVERSATION_THINK_TIMEOUT_MS', 45_000))]));
      history.push({ role: 'user', content: text }, { role: 'assistant', content: reply });
      if (history.length > 20) history.splice(0, history.length - 20);
      return reply;
    },
    synthesize: async (text, signal) => {
      if (common) return (await common.renderSpeechFile(text, { signal })).outputPath;
      if (signal.aborted) throw new Error('Conversation interrupted');
      const budget = AbortSignal.any([signal, AbortSignal.timeout(conversationBudget('CODEBUDDY_CONVERSATION_TTS_TIMEOUT_MS', 10_000))]);
      const hit = getVoiceLibrary().lookup(text);
      if (hit) {
        const copy = path.join(root, `bank-${randomUUID()}.wav`);
        try {
          if (path.extname(hit.file).toLowerCase() === '.wav') await copyFile(hit.file, copy);
          else await run(process.env.CODEBUDDY_FFMPEG_BIN || 'ffmpeg', ['-v', 'error', '-i', hit.file, copy], budget);
          const data = await readFile(copy);
          if (data.length < 44 || data.toString('ascii', 0, 4) !== 'RIFF') throw new Error('Invalid bank WAV');
          return copy;
        } catch { await remove(copy); }
      }
      return piper(text, budget);
    },
    play: async (wav, signal) => {
      const output = process.env.CODEBUDDY_CONVERSATION_OUTPUT_DIR;
      if (output) {
        await mkdir(output, { recursive: true });
        const target = path.join(output, `${randomUUID()}.wav`);
        const partial = `${target}.partial`;
        try { await copyFile(wav, partial); await rename(partial, target); }
        finally { await remove(partial); }
        // File sink preserves playback duration, so echo admission is exercised.
        const data = await readFile(wav);
        const byteRate = data.readUInt32LE(28);
        if (!byteRate) throw new Error('Invalid playback WAV');
        await delay((data.length - 44) / byteRate * 1000, undefined, { signal });
      } else {
        const command = os.platform() === 'darwin' ? 'afplay' : 'aplay';
        await run(command, [wav], signal);
      }
    },
    remove,
    trace: (event, data = {}) => logger.info(`[conversation] ${event} ${JSON.stringify(data)}`),
  });
  let inputSession: string | undefined; let sequence = -1;
  const bus = getGlobalEventBus();
  const listener = bus.on('sensory:perception', event => {
    const meta = event.metadata;
    if (meta?.modality !== 'audio') return;
    const payload = meta.payload as { session?: unknown; seq?: unknown; pcm?: unknown } | undefined;
    if (!payload || typeof payload.session !== 'string' || payload.session.length > 64) return;
    if (meta.kind === 'conversation_stop' && payload.session === inputSession) { session.stop(); stt.close(); return; }
    if (meta.kind !== 'conversation_pcm' || typeof payload.pcm !== 'string'
      || payload.pcm.length !== 4268 || !Number.isSafeInteger(payload.seq) || (payload.seq as number) < 0) return;
    if (inputSession && inputSession !== payload.session) return;
    if ((payload.seq as number) <= sequence) return; // reconnect retries cannot duplicate audio
    if (sequence >= 0 && payload.seq !== sequence + 1) {
      logger.warn('[conversation] capture gap; restart required'); session.stop(); stt.close(); return;
    }
    const block = Buffer.from(payload.pcm, 'base64');
    if (block.length !== CONVERSATION_BLOCK_BYTES) return;
    inputSession = payload.session; sequence = payload.seq as number;
    session.feed(block);
  });
  const stop = () => { bus.off(listener); session.stop(); stt.close(); };
  const ready = session.start().catch(error => { stop(); throw error; });
  return { ready, stop };
}
