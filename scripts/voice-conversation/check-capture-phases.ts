/** Exhaustive PCM alignment check; no microphone, playback, STT or model. */
import { readFileSync } from 'fs';
import { ConversationCaptureDetector, CONVERSATION_BLOCK_BYTES } from '../../src/sensory/conversation-detectors.js';

function wavPcm(file: string): Buffer {
  const wav = readFileSync(file);
  if (wav.toString('ascii', 0, 4) !== 'RIFF' || wav.toString('ascii', 8, 12) !== 'WAVE') throw new Error('Expected RIFF WAV');
  let format = false;
  for (let i = 12; i + 8 <= wav.length;) {
    const id = wav.toString('ascii', i, i + 4); const size = wav.readUInt32LE(i + 4); const data = i + 8;
    if (data + size > wav.length) throw new Error('Truncated WAV');
    if (id === 'fmt ') {
      format = size >= 16 && wav.readUInt16LE(data) === 1 && wav.readUInt16LE(data + 2) === 1
        && wav.readUInt32LE(data + 4) === 16000 && wav.readUInt16LE(data + 14) === 16;
    }
    if (id === 'data') { if (!format) throw new Error('Expected PCM16 mono 16 kHz'); return wav.subarray(data, data + size); }
    i = data + size + size % 2;
  }
  throw new Error('No PCM data');
}
const manifest = process.argv[2];
if (!manifest) throw new Error('Usage: tsx scripts/voice-conversation/check-capture-phases.ts <manifest.json>');
const fixtures = JSON.parse(readFileSync(manifest, 'utf8')) as Array<{ turn: number; wav: string }>;
let checked = 0; let failures = 0; let paddingFailures = 0;
for (const fixture of fixtures) {
  const pcm = wavPcm(fixture.wav);
  let first = -1; let last = -1;
  for (let i = 0; i < pcm.length; i += 2) {
    if (Math.abs(pcm.readInt16LE(i)) > 300) { if (first < 0) first = i; last = i; }
  }
  if (first < 0) throw new Error('Expected non-silent synthetic fixture');
  const useful = pcm.subarray(first, last + 2);
  let firstNonzero = 0; let afterNonzero = pcm.length;
  while (firstNonzero < afterNonzero && pcm.readInt16LE(firstNonzero) === 0) firstNonzero += 2;
  while (afterNonzero > firstNonzero && pcm.readInt16LE(afterNonzero - 2) === 0) afterNonzero -= 2;
  const canonical = Buffer.concat([Buffer.alloc(9600), pcm.subarray(firstNonzero, afterNonzero), Buffer.alloc(6400)]);
  let paddingFailed = 0;
  const failedOffsets: number[] = [];
  // All 1600 sample positions within a 100 ms block, not only the five
  // 20 ms packet positions used by the arecord fixture transport.
  for (let phase = 0; phase < 1600; phase++) {
    const input = Buffer.concat([Buffer.alloc((8000 + phase) * 2), pcm, Buffer.alloc(48000 * 2)]);
    const detector = new ConversationCaptureDetector();
    let captured: Buffer | undefined;
    for (let i = 0; i + CONVERSATION_BLOCK_BYTES <= input.length; i += CONVERSATION_BLOCK_BYTES) {
      const result = detector.advance(input.subarray(i, i + CONVERSATION_BLOCK_BYTES));
      if (result) { captured = result.pcm; break; }
    }
    checked++;
    if (!captured?.includes(useful)) { failedOffsets.push(phase); failures++; }
    if (!captured?.equals(canonical)) { paddingFailed++; paddingFailures++; }
  }
  process.stdout.write(JSON.stringify({ turn: fixture.turn, phases: 1600, failed: failedOffsets.length, paddingFailed,
    firstFailedOffsets: failedOffsets.slice(0, 10) }) + '\n');
}
process.stdout.write(JSON.stringify({ checked, failures, paddingFailures }) + '\n');
if (failures || paddingFailures) process.exitCode = 1;
