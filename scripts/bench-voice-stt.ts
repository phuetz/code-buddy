/**
 * Banc STT du mode vocal : passe le corpus synthétique `tests/fixtures/voice-gpu/` par le vrai
 * chemin `transcribeWav` (travailleur faster-whisper résident), et écrit latences, WER et textes
 * en JSON. Aucun micro, aucun haut-parleur. La variable GPU se règle dans l'environnement.
 *
 *   CODEBUDDY_SPEECH_PYTHON=… npx tsx scripts/bench-voice-stt.ts [--repeats 3] [--json out.json]
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { transcribeWav } from '../src/sensory/speech-reaction.js';

const fixtures = fileURLToPath(new URL('../tests/fixtures/voice-gpu/', import.meta.url));
const phrases = JSON.parse(readFileSync(join(fixtures, 'phrases.json'), 'utf8')) as Array<{
  file: string;
  text: string;
}>;

const arg = (name: string): string | undefined => {
  const index = process.argv.indexOf(name);
  return index > 0 ? process.argv[index + 1] : undefined;
};

const words = (text: string): string[] =>
  text.toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').filter(Boolean);

function editDistance(a: string[], b: string[]): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(
        (row[j] ?? 0) + 1,
        (next[j - 1] ?? 0) + 1,
        (row[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    row = next;
  }
  return row[b.length] ?? 0;
}

const percentile = (values: number[], p: number): number => {
  const sorted = [...values].sort((x, y) => x - y);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;
};

async function main(): Promise<void> {
  process.env.CODEBUDDY_SPEECH_ENGINE ??= 'faster-whisper';
  process.env.CODEBUDDY_SPEECH_WORKER ??= 'true';
  process.env.CODEBUDDY_SPEECH_MODEL ??= 'small';
  const repeats = Number(arg('--repeats') ?? 3);
  const started = performance.now();
  await transcribeWav(join(fixtures, phrases[0]!.file));
  const firstMs = performance.now() - started;
  const runs: Array<{ file: string; ms: number; text: string; edits: number; refWords: number }> = [];
  for (let round = 0; round < repeats; round++) {
    for (const phrase of phrases) {
      const t0 = performance.now();
      const text = await transcribeWav(join(fixtures, phrase.file));
      const ms = performance.now() - t0;
      const ref = words(phrase.text);
      runs.push({ file: phrase.file, ms, text, edits: editDistance(ref, words(text)), refWords: ref.length });
    }
  }
  const ms = runs.map((run) => run.ms);
  const summary = {
    model: process.env.CODEBUDDY_SPEECH_MODEL,
    gpuVariable: process.env.CODEBUDDY_STT_GPU ?? null,
    firstCallMs: Math.round(firstMs),
    runs: runs.length,
    p50Ms: Math.round(percentile(ms, 50)),
    p95Ms: Math.round(percentile(ms, 95)),
    werPercent: Number(
      ((100 * runs.reduce((s, r) => s + r.edits, 0)) / runs.reduce((s, r) => s + r.refWords, 0)).toFixed(2),
    ),
    texts: Object.fromEntries(runs.slice(0, phrases.length).map((r) => [r.file, r.text])),
  };
  const out = arg('--json');
  if (out) writeFileSync(out, JSON.stringify({ summary, runs }, null, 2));
  console.log(JSON.stringify(summary, null, 2));
}

main()
  .then(() => process.exit(0))
  .catch((error: unknown) => {
    console.error(error);
    process.exit(1);
  });
