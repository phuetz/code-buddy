/**
 * Réserve C-05 : un iTXt PNG compressé et un JPEG qui n'a que des coordonnées
 * GPS échappaient à la garde Vitest. Fixtures synthétiques, sans donnée réelle.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { readTrackedFileView, readTrackedTextFile } from '../helpers/tracked-text-files.js';

const SENTINEL = ['/', 'home', '/', 'pat', 'rice', '/', 'qa-media-itxt'].join('');
const GPS = ['coordonnees', '-gps'].join('');
const dirs: string[] = [];

function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length);
  const typed = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(typed) >>> 0);
  return Buffer.concat([head, typed, tail]);
}

function compressedItxtPng(text: string): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0);
  ihdr.writeUInt32BE(1, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const compressed = deflateSync(Buffer.from(text, 'utf8'));
  const itxt = Buffer.concat([
    Buffer.from('Comment'),
    Buffer.from([0, 1, 0, 0, 0]),
    compressed,
  ]);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('iTXt', itxt),
    pngChunk('IDAT', deflateSync(Buffer.from([0, 1, 2, 3]))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** JPEG minimal : IFD GPS (latitude Nord), aucun texte privé. */
function gpsOnlyJpeg(): Buffer {
  const tiff = Buffer.alloc(44);
  tiff.write('II', 0, 'latin1');
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(1, 8);
  tiff.writeUInt16LE(0x8825, 10);
  tiff.writeUInt16LE(4, 12);
  tiff.writeUInt32LE(1, 14);
  tiff.writeUInt32LE(26, 18);
  tiff.writeUInt32LE(0, 22);
  tiff.writeUInt16LE(1, 26);
  tiff.writeUInt16LE(1, 28);
  tiff.writeUInt16LE(2, 30);
  tiff.writeUInt32LE(2, 32);
  tiff[36] = 0x4e;
  tiff.writeUInt32LE(0, 40);
  const exif = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  const app1 = Buffer.alloc(4 + exif.length);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1.writeUInt16BE(2 + exif.length, 2);
  exif.copy(app1, 4);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app1, Buffer.from([0xff, 0xd9])]);
}

function plainJpeg(): Buffer {
  return Buffer.from([0xff, 0xd8, 0xff, 0xd9]);
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('annotations de médias suivis', () => {
  it('voit le texte d’un iTXt PNG compressé, absent des octets en clair', () => {
    const png = compressedItxtPng(SENTINEL);
    expect(png.includes(Buffer.from(SENTINEL))).toBe(false);
    const dir = mkdtempSync(join(tmpdir(), 'cb-itxt-'));
    dirs.push(dir);
    const file = join(dir, 'note.png');
    writeFileSync(file, png);
    expect(readTrackedTextFile(file)).toContain(SENTINEL);
  });

  it('signale un JPEG qui ne contient que des coordonnées GPS', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cb-gps-'));
    dirs.push(dir);
    const gps = join(dir, 'lieu.jpg');
    const plain = join(dir, 'vide.jpg');
    writeFileSync(gps, gpsOnlyJpeg());
    writeFileSync(plain, plainJpeg());
    expect(readTrackedFileView(gps).gps).toBe(true);
    expect(readTrackedFileView(gps).text.includes(SENTINEL)).toBe(false);
    expect(readTrackedFileView(plain).gps).toBe(false);
    expect(readTrackedTextFile(gps).includes(GPS)).toBe(false);
  });
});
