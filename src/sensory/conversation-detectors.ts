/** PCM16/16 kHz, 100 ms. Port of buddy-conversation 87b8646607, conversation profile. */
export const CONVERSATION_BLOCK_BYTES = 3200;
export type TurnState = 'attente' | 'parole' | 'fini' | 'muet';
export interface TurnSettings { waitMax: number; silenceEnd: number; durationMax: number; brief: number }
export const CONVERSATION_SETTINGS: TurnSettings = { waitMax: 12, silenceEnd: 2.5, durationMax: 90, brief: 0.2 };

function positive(value: number): void {
  if (!Number.isFinite(value) || value <= 0) throw new Error('Valeur finie positive requise');
}
export function pcmRms(pcm: Buffer): number {
  if (pcm.length % 2) throw new Error('PCM16 tronqué');
  let sum = 0;
  for (let i = 0; i < pcm.length; i += 2) sum += pcm.readInt16LE(i) ** 2;
  return pcm.length ? Math.sqrt(sum / (pcm.length / 2)) : 0;
}
function checkBlock(block: Buffer): void {
  if (block.length !== CONVERSATION_BLOCK_BYTES) throw new Error('Bloc de 100 ms PCM16/16 kHz requis');
}
// A weak returning syllable can be diluted by a 100 ms block boundary.
// Only extend an open turn / invalidate calm; onset still uses the common 100 ms RMS.
function hasShortSpeech(block: Buffer, threshold: number): boolean {
  for (let offset = 0; offset < block.length; offset += 640) {
    if (pcmRms(block.subarray(offset, offset + 640)) > threshold) return true;
  }
  return false;
}
export function calibrateNoise(blocks: Buffer[], ceiling = 600): number {
  positive(ceiling);
  if (!blocks.length || blocks.some(b => !b.length)) throw new Error('Calibrage vide');
  const levels = blocks.map(pcmRms).sort((a, b) => a - b);
  const mid = Math.floor(levels.length / 2);
  return Math.min(ceiling, levels.length % 2 ? levels[mid]! : (levels[mid - 1]! + levels[mid]!) / 2);
}
export function noiseThreshold(noise: number): number {
  if (!Number.isFinite(noise) || noise < 0) throw new Error('Bruit invalide');
  return Math.max(3 * noise, 300);
}
export class TurnDetector {
  readonly threshold: number;
  start: number | undefined;
  quiet = 0;
  index = -1;
  constructor(noise: number, readonly settings: TurnSettings = CONVERSATION_SETTINGS) {
    Object.values(settings).forEach(positive);
    this.threshold = noiseThreshold(noise);
  }
  advance(block: Buffer): TurnState {
    checkBlock(block);
    this.index++;
    const loud = pcmRms(block) > this.threshold;
    if (this.start === undefined) {
      if (loud) { this.start = this.index; this.quiet = 0; return 'parole'; }
      return this.index > this.settings.waitMax * 10 ? 'muet' : 'attente';
    }
    this.quiet = loud || hasShortSpeech(block, this.threshold) ? 0 : this.quiet + 1;
    if (this.quiet >= this.settings.silenceEnd * 10) {
      if (this.index - this.quiet - this.start + 1 < this.settings.brief * 10) {
        this.start = undefined; this.quiet = 0; return 'attente';
      }
      return 'fini';
    }
    return this.index - this.start >= this.settings.durationMax * 10 ? 'fini' : 'parole';
  }
  piece(): [number, number] | undefined {
    return this.start === undefined ? undefined : [this.start, this.index - this.quiet];
  }
}
export class QuietDetector {
  quiet = 0;
  readonly threshold: number;
  readonly needed: number;
  constructor(noise: number, seconds = 2) {
    positive(seconds); this.threshold = noiseThreshold(noise); this.needed = Math.max(1, Math.round(seconds * 10));
  }
  advance(block: Buffer): boolean {
    checkBlock(block);
    this.quiet = hasShortSpeech(block, this.threshold) ? 0 : this.quiet + 1;
    return this.quiet >= this.needed;
  }
}
export interface ConversationCapture { pcm: Buffer; reason: 'silence' | 'duration'; start: number; end: number }
/** Kept after the last speech block; Piper fixture tails end ≤ 305 ms after it. */
export const CONVERSATION_POST_ROLL_BLOCKS = 6;
const EDGE_WINDOW_BYTES = 640; // 20 ms
/** Bytes [first, afterLast) once edge room noise at or below `floor` is removed.
 * 20 ms windows find the speech (single noise peaks may exceed the floor), then the
 * cut is refined sample by sample from one window outside it: a weak onset or tail
 * diluted in a quiet window is kept, at worst 20 ms of noise per edge remains.
 * With floor 0 this is exactly the digital-zero trim.
 */
function speechBounds(pcm: Buffer, floor: number): [number, number] {
  // One grid for both edges: the active head window bounds the tail search.
  const active = (offset: number) => pcmRms(pcm.subarray(offset, offset + EDGE_WINDOW_BYTES)) > floor;
  let head = 0;
  while (head < pcm.length && !active(head)) head += EDGE_WINDOW_BYTES;
  if (head >= pcm.length) return [0, 0];
  let tail = head;
  for (let offset = pcm.length - 2 - (pcm.length - 2) % EDGE_WINDOW_BYTES; offset > head; offset -= EDGE_WINDOW_BYTES) {
    if (active(offset)) { tail = offset; break; }
  }
  let first = Math.max(0, head - EDGE_WINDOW_BYTES);
  let afterLast = Math.min(pcm.length, tail + 2 * EDGE_WINDOW_BYTES);
  while (first < afterLast && Math.abs(pcm.readInt16LE(first)) <= floor) first += 2;
  while (afterLast > first && Math.abs(pcm.readInt16LE(afterLast - 2)) <= floor) afterLast -= 2;
  return [first, afterLast];
}
/** Bounded capture; replay calibration and keep 300 ms of pre-roll.
 * A silence-closed turn keeps a short post-roll after the detected speech end,
 * then trims edge room noise relative to the calibrated level (2 × noise, below the
 * 3 × noise speech threshold; 0 in a digitally silent room). Edges are normalized
 * to 300 ms before / 200 ms after: otherwise packet alignment changes Whisper
 * decoding even when the kept audio is identical.
 */
export class ConversationCaptureDetector {
  noise: number | undefined;
  private calibration: Buffer[] = [];
  private blocks: Buffer[] = [];
  private turn?: TurnDetector;
  constructor(private readonly settings = CONVERSATION_SETTINGS) {}
  get inTurn(): boolean { return this.turn?.start !== undefined; }
  reset(): void { this.blocks = []; this.turn = this.noise === undefined ? undefined : new TurnDetector(this.noise, this.settings); }
  advance(block: Buffer): ConversationCapture | undefined {
    checkBlock(block);
    if (this.noise === undefined) {
      this.calibration.push(Buffer.from(block));
      if (this.calibration.length < 5) return;
      this.noise = calibrateNoise(this.calibration);
      this.reset();
      for (const early of this.calibration) this.consume(early);
      this.calibration = [];
      return;
    }
    return this.consume(block);
  }
  private consume(block: Buffer): ConversationCapture | undefined {
    this.blocks.push(Buffer.from(block));
    const state = this.turn!.advance(block);
    if (state === 'fini') {
      const [start, end] = this.turn!.piece()!;
      const reason = this.turn!.quiet >= this.settings.silenceEnd * 10 ? 'silence' : 'duration';
      let pcm: Buffer;
      if (reason === 'silence') {
        const acquired = Buffer.concat(this.blocks.slice(Math.max(0, start - 3), end + 1 + CONVERSATION_POST_ROLL_BLOCKS));
        const [first, afterLast] = speechBounds(acquired, 2 * this.noise!);
        pcm = Buffer.concat([Buffer.alloc(9600), acquired.subarray(first, afterLast), Buffer.alloc(6400)]);
      } else pcm = Buffer.concat(this.blocks.slice(Math.max(0, start - 3)));
      const result: ConversationCapture = { pcm, reason, start, end };
      this.reset(); return result;
    }
    // Includes waiting and rejected blips: no unbounded PCM accumulation.
    if (state === 'muet' || this.blocks.length >= 1050) this.reset();
    return;
  }
}
export function filterWhisperSegments(segments: string[]): string {
  const markers = ['amara.org', 'sous-titres realises', 'sous-titrage', "merci d'avoir regarde", 'abonnez-vous'];
  return segments.filter(text => {
    const normalized = text.toLowerCase().replace(/[‘’]/g, "'").normalize('NFD').replace(/\p{M}/gu, '');
    return !markers.some(marker => normalized.includes(marker));
  }).map(s => s.trim()).filter(Boolean).join(' ');
}
export function pcmWav(pcm: Buffer): Buffer {
  const header = Buffer.alloc(44);
  header.write('RIFF'); header.writeUInt32LE(36 + pcm.length, 4); header.write('WAVEfmt ', 8);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(16000, 24); header.writeUInt32LE(32000, 28); header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34); header.write('data', 36); header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}
