/** Real local codecs, file sink only. No microphone, player, cloud or model download. */
import { writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { getSpeechService, renderSpeechFile } from '../../src/voice/speech-service.js';

const [input, output] = process.argv.slice(2);
if (!input || !output) throw new Error('Usage: tsx scripts/voice-contract/verify-files.ts INPUT.wav RESULT.json');
const service = getSpeechService();
const results: unknown[] = [];
const measure = async (name: string, work: () => Promise<unknown>) => {
  const start = performance.now();
  try { const result = await work(); results.push({ name, ok: true, elapsedMs: Math.round(performance.now() - start), result }); }
  catch (error) {
    const e = error as Error & { code?: string; attempts?: unknown };
    results.push({ name, ok: false, elapsedMs: Math.round(performance.now() - start), error: e.message, code: e.code, attempts: e.attempts });
  }
};
try {
  for (const engine of ['faster-whisper', 'parakeet']) {
    await measure(`${engine}:prepare`, () => service.prepare({ engine, timeoutMs: 120_000 }));
    await measure(`${engine}:file`, () => service.transcribe(resolve(input), { engine }));
  }
  for (const engine of ['piper', 'pocket', 'voicebox']) {
    await measure(`${engine}:wav`, () => renderSpeechFile('Bonjour. Le banc reste muet.', { engine, outputPath: resolve(output + `.${engine}.wav`), timeoutMs: 10_000 }));
  }
  await measure('note:ogg', () => renderSpeechFile('Bonjour.', { engine: 'piper', format: 'ogg', outputPath: resolve(output + '.ogg') }));
} finally {
  service.close();
  await writeFile(output, JSON.stringify({ input: resolve(input), results }, null, 2) + '\n');
}
