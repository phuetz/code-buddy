/** File-only French STT comparison. Never opens a microphone, player or service bridge. */
import { readFile, writeFile, realpath } from 'node:fs/promises';
import { resolve, join, basename, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { performance } from 'node:perf_hooks';
import { transcribeWavWithMetadata, closeIdleSpeechWorkers } from '../../src/sensory/speech-reaction.js';

const { values } = parseArgs({ options: {
  corpus: { type: 'string' }, output: { type: 'string' }, engine: { type: 'string' },
} });
if (!values.corpus || !values.output || !['faster-whisper', 'sherpa-rs'].includes(values.engine ?? '')) {
  throw new Error('stt-measure.ts --corpus DIR --output NEW_JSON --engine faster-whisper|sherpa-rs');
}
const home = await realpath(process.env.HOME ?? '.');
if (basename(home) !== 'home' || !home.split(sep).includes('_qa')) throw new Error('Isolated QA HOME required');
// Disable fallback so a broken Parakeet run can never be reported as its success.
process.env.CODEBUDDY_SPEECH_FALLBACK = 'false';
process.env.CODEBUDDY_SPEECH_LOG_TRANSCRIPTS = 'false';
const corpus = resolve(values.corpus);
const cases = (await readFile(join(corpus, 'manifest.jsonl'), 'utf8')).trim().split('\n').map(line => JSON.parse(line) as {
  id: number; file: string; human_reference_file?: string; category: string; scenario: string;
});
if (cases.length !== 30 || cases.some(c => [c.file, c.human_reference_file].some(f => f && basename(f) !== f))) throw new Error('Invalid corpus');
const rows: Array<Record<string, unknown>> = [];
let peakRssKiB = 0;
async function familyRss(pid: number): Promise<number> {
  try {
    const status = await readFile(`/proc/${pid}/status`, 'utf8');
    const children = (await readFile(`/proc/${pid}/task/${pid}/children`, 'utf8')).trim();
    const own = Number(status.match(/^VmRSS:\s+(\d+)/m)?.[1] ?? 0);
    return own + (await Promise.all(children ? children.split(/\s+/).map(child => familyRss(Number(child))) : [])).reduce((a, b) => a + b, 0);
  } catch { return 0; }
}
let sampling = false;
const monitor = setInterval(() => {
  if (sampling) return;
  sampling = true;
  void familyRss(process.pid).then(rss => { peakRssKiB = Math.max(peakRssKiB, rss); }).finally(() => { sampling = false; });
}, 100);
try {
  for (let pass = 0; pass < 2; pass++) {
    for (const item of cases) {
      const started = performance.now();
      try {
        const result = await transcribeWavWithMetadata(join(corpus, item.human_reference_file ?? item.file), values.engine as 'faster-whisper' | 'sherpa-rs');
        rows.push({ id: item.id, pass, cold: pass === 0 && item.id === 1,
          category: item.category, scenario: item.scenario, engine: result.engine,
          decodeMs: performance.now() - started, text: result.text, ok: result.engine === values.engine });
      } catch {
        rows.push({ id: item.id, pass, ok: false, decodeMs: performance.now() - started });
      }
    }
  }
} finally {
  clearInterval(monitor);
  await closeIdleSpeechWorkers();
}
await writeFile(resolve(values.output), JSON.stringify({ engine: values.engine, boundary: 'file_decode_not_live_endpoint',
  memory: { peakRssKiB, method: 'own_process_family_sampled_100ms' }, rows }, null, 2), { flag: 'wx' });
console.log(JSON.stringify({ engine: values.engine, cases: rows.length, successful: rows.filter(row => row.ok).length, peakRssKiB }));
