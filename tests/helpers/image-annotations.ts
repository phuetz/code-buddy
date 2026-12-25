/**
 * Texte des chunks PNG tEXt / zTXt / iTXt (y compris compressés) et présence
 * d'un IFD GPS JPEG (tag 0x8825). Aucune dépendance native : zlib seulement.
 * Ne jette pas : un média illisible n'ajoute rien.
 */
import { inflateSync } from 'node:zlib';

export interface ImageAnnotations {
  texts: string[];
  gps: boolean;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function inspectImageAnnotations(data: Buffer): ImageAnnotations {
  try {
    if (data.length >= 8 && data.subarray(0, 8).equals(PNG_SIGNATURE)) return inspectPng(data);
    if (data.length >= 2 && data[0] === 0xff && data[1] === 0xd8) return { texts: [], gps: jpegHasGps(data) };
  } catch {
    return { texts: [], gps: false };
  }
  return { texts: [], gps: false };
}

function inspectPng(data: Buffer): ImageAnnotations {
  const texts: string[] = [];
  let offset = 8;
  while (offset + 12 <= data.length) {
    const length = data.readUInt32BE(offset);
    const type = data.toString('latin1', offset + 4, offset + 8);
    const start = offset + 8;
    const end = start + length;
    if (end + 4 > data.length) break;
    const chunk = data.subarray(start, end);
    if (type === 'tEXt') {
      const text = textAfterKeyword(chunk);
      if (text) texts.push(text);
    } else if (type === 'zTXt') {
      const nul = chunk.indexOf(0);
      if (nul >= 0 && nul + 2 < chunk.length) {
        const inflated = inflateOrEmpty(chunk.subarray(nul + 2));
        if (inflated) texts.push(inflated);
      }
    } else if (type === 'iTXt') {
      const text = decodeItxt(chunk);
      if (text) texts.push(text);
    } else if (type === 'IEND') {
      break;
    }
    offset = end + 4;
  }
  return { texts, gps: false };
}

function textAfterKeyword(chunk: Buffer): string | null {
  const nul = chunk.indexOf(0);
  if (nul < 0 || nul + 1 >= chunk.length) return null;
  const text = chunk.subarray(nul + 1).toString('latin1');
  return text.length > 0 ? text : null;
}

function decodeItxt(chunk: Buffer): string | null {
  const nul = chunk.indexOf(0);
  if (nul < 0 || nul + 3 > chunk.length) return null;
  const compressed = chunk[nul + 1] === 1;
  let position = nul + 3;
  const languageEnd = chunk.indexOf(0, position);
  if (languageEnd < 0) return null;
  position = languageEnd + 1;
  const translatedEnd = chunk.indexOf(0, position);
  if (translatedEnd < 0) return null;
  const text = chunk.subarray(translatedEnd + 1);
  const decoded = compressed ? inflateOrEmpty(text) : text.toString('utf8');
  return decoded && decoded.length > 0 ? decoded : null;
}

function inflateOrEmpty(data: Buffer): string | null {
  try {
    const text = inflateSync(data).toString('utf8');
    return text.length > 0 ? text : null;
  } catch {
    return null;
  }
}

function jpegHasGps(data: Buffer): boolean {
  let index = 2;
  while (index + 4 < data.length) {
    if (data[index] !== 0xff) break;
    while (index < data.length && data[index] === 0xff) index += 1;
    if (index >= data.length) break;
    const marker = data[index];
    index += 1;
    if (marker === undefined || marker === 0xda || marker === 0xd9) break;
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (index + 2 > data.length) break;
    const length = data.readUInt16BE(index);
    if (length < 2 || index + length > data.length) break;
    if (marker === 0xe1) {
      const payload = data.subarray(index + 2, index + length);
      if (payload.subarray(0, 6).toString('latin1') === 'Exif\0\0' && tiffHasGps(payload.subarray(6))) {
        return true;
      }
    }
    index += length;
  }
  return false;
}

function tiffHasGps(tiff: Buffer): boolean {
  if (tiff.length < 8) return false;
  const little = tiff[0] === 0x49 && tiff[1] === 0x49;
  const big = tiff[0] === 0x4d && tiff[1] === 0x4d;
  if (!little && !big) return false;
  const u16 = (offset: number): number => (little ? tiff.readUInt16LE(offset) : tiff.readUInt16BE(offset));
  const u32 = (offset: number): number => (little ? tiff.readUInt32LE(offset) : tiff.readUInt32BE(offset));
  if (u16(2) !== 42) return false;
  return ifdPointsAtGps(tiff, u32(4), u16, u32);
}

function ifdPointsAtGps(
  tiff: Buffer,
  ifd: number,
  u16: (offset: number) => number,
  u32: (offset: number) => number,
): boolean {
  if (ifd < 0 || ifd + 2 > tiff.length) return false;
  const count = u16(ifd);
  const base = ifd + 2;
  if (count > 64 || base + count * 12 > tiff.length) return false;
  for (let entry = 0; entry < count; entry += 1) {
    const offset = base + entry * 12;
    if (u16(offset) !== 0x8825) continue;
    const gps = u32(offset + 8);
    if (gps + 2 > tiff.length) return false;
    return u16(gps) > 0;
  }
  return false;
}
