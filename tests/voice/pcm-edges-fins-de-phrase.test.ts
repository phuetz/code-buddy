import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { conditionPcm16Wav, Pcm16WavStreamEdges } from '../../src/voice/pcm-edges.js';
import { loadVoiceEdgeSettings } from '../../src/config/voice-edges-data.js';
import { removeTestDir } from '../helpers/tmp.js';

const RATE = 24_000;

function wav(samples: Int16Array): Buffer {
  const payload = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
  const out = Buffer.alloc(44 + payload.length);
  out.write('RIFF', 0, 'ascii');
  out.writeUInt32LE(out.length - 8, 4);
  out.write('WAVEfmt ', 8, 'ascii');
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(RATE, 24);
  out.writeUInt32LE(RATE * 2, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36, 'ascii');
  out.writeUInt32LE(payload.length, 40);
  payload.copy(out, 44);
  return out;
}

/** 200 ms parole à -12 dBFS, puis une décroissance douce de `tailMs` à `tailDbfs`, puis du silence. */
function sentence(tailMs: number, tailDbfs: number): Int16Array {
  const lead = Math.round(RATE * 0.3);
  const speech = Math.round(RATE * 0.2);
  const tail = Math.round(RATE * tailMs / 1000);
  const quiet = Math.round(RATE * 0.4);
  const out = new Int16Array(lead + speech + tail + quiet);
  const speechAmp = 32767 * 10 ** (-12 / 20);
  const tailAmp = 32767 * 10 ** (tailDbfs / 20);
  for (let i = 0; i < speech; i++) out[lead + i] = Math.round(speechAmp * Math.sin(i * 0.31));
  for (let i = 0; i < tail; i++) out[lead + speech + i] = Math.round(tailAmp * Math.sin(i * 0.17));
  return out;
}

function body(file: Buffer): Buffer {
  return file.subarray(44);
}

function streamBody(file: Buffer, sizes: number[], options = {}): Buffer {
  const edges = new Pcm16WavStreamEdges(options);
  const parts: Buffer[] = [];
  let offset = 0;
  let k = 0;
  while (offset < file.length) {
    const size = sizes[k++ % sizes.length]!;
    parts.push(...edges.push(file.subarray(offset, offset + size)));
    offset += size;
  }
  parts.push(...edges.flush());
  return body(Buffer.concat(parts));
}

describe('fins de phrase : bords PCM', () => {
  let home: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-voice-edges-'));
    vi.stubEnv('CODEBUDDY_HOME', home);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    removeTestDir(home);
  });

  it('garde une décroissance douce (-56 dBFS) que l\'ancien seuil de queue (-50) coupait', () => {
    const source = wav(sentence(120, -56));
    const kept = body(conditionPcm16Wav(source)).length;
    // Reconstitution de l'ancien comportement : seuil symétrique -50 dBFS.
    const old = body(conditionPcm16Wav(source, { thresholdDbfs: -50 })).length;
    const gainMs = ((kept - old) / 2 / RATE) * 1000;
    expect(gainMs).toBeGreaterThan(100); // les 120 ms de décroissance sont conservées
    // Le silence net reste rogné : pas de 400 ms de silence en plus.
    expect(kept / 2 / RATE).toBeLessThan(0.2 + 0.12 + 0.05);
  });

  it('flux : identique au mode fichier pour tout découpage, chunks impairs compris', () => {
    const source = wav(sentence(120, -56));
    const expected = body(conditionPcm16Wav(source));
    for (const sizes of [[4096], [4095], [1001], [333], [64], [7], [1], [3, 5, 4097, 2]]) {
      const got = streamBody(source, sizes);
      expect(got.equals(expected), `découpage ${sizes.join(',')}`).toBe(true);
    }
  });

  it('flux : la décroissance finale est jouée (dernier échantillon utile identique à la source)', () => {
    const samples = sentence(150, -57);
    const got = streamBody(wav(samples), [1000]);
    const threshold = 32767 * 10 ** (-60 / 20);
    let lastSource = -1;
    samples.forEach((v, i) => { if (Math.abs(v) >= threshold) lastSource = i; });
    let lastGot = -1;
    for (let i = 0; i < got.length / 2; i++) if (Math.abs(got.readInt16LE(i * 2)) >= threshold) lastGot = i;
    const lead = Math.round(RATE * 0.3) - Math.round(RATE * 0.02);
    // Au fondu de 5 ms près, la fin de la source se retrouve dans le flux.
    expect(lastGot + lead).toBeGreaterThan(lastSource - Math.round(RATE * 0.006));
  });

  it('le début de la queue retenue n\'est jamais rogné (silence interne conservé)', () => {
    const lead = Math.round(RATE * 0.3);
    const samples = new Int16Array(lead + RATE);
    const amp = Math.round(32767 * 10 ** (-12 / 20));
    for (let i = 0; i < 400; i++) samples[lead + i] = Math.round(amp * Math.sin(i * 0.3));
    // pause interne de 300 ms puis deuxième mot
    for (let i = 0; i < 400; i++) samples[lead + 400 + 7200 + i] = Math.round(amp * Math.sin(i * 0.3));
    const source = wav(samples);
    expect(streamBody(source, [1000]).equals(body(conditionPcm16Wav(source)))).toBe(true);
  });

  it('surcharge utilisateur valide : appliquée ; invalide : ignorée en entier', () => {
    const file = path.join(home, '.codebuddy', 'voice-edges.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ tail: { thresholdDbfs: -50 } }));
    expect(loadVoiceEdgeSettings().tail.thresholdDbfs).toBe(-50);
    expect(loadVoiceEdgeSettings().head.thresholdDbfs).toBe(-50);
    fs.writeFileSync(file, JSON.stringify({ tail: { thresholdDbfs: 5 }, fadeMs: 9 }));
    const settings = loadVoiceEdgeSettings();
    expect(settings.tail.thresholdDbfs).toBe(-60);
    expect(settings.fadeMs).toBe(5);
  });
});
