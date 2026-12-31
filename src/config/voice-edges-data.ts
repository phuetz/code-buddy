import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import bundled from './data/voice-edges.json' with { type: 'json' };
import { isMissingConfigFile } from '../utils/config-file.js';
import { logger } from '../utils/logger.js';

/**
 * Silence trimming applied to the edges of a synthesized sentence.
 * Bundled values live in `data/voice-edges.json`; a per-user overlay at
 * `<CODEBUDDY_HOME|HOME>/.codebuddy/voice-edges.json` may override any field.
 * The tail threshold is deliberately lower than the head one: a sentence ends in
 * a soft decay that must not be cut as if it were silence.
 */
export interface VoiceEdgeSide {
  thresholdDbfs: number;
  marginMs: number;
}
export interface VoiceEdgeSettings {
  head: VoiceEdgeSide;
  tail: VoiceEdgeSide;
  fadeMs: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function checkSide(value: unknown, label: string): Partial<VoiceEdgeSide> {
  if (!isRecord(value)) throw new Error(`${label}: objet attendu`);
  const out: Partial<VoiceEdgeSide> = {};
  for (const key of Object.keys(value)) {
    if (key !== 'thresholdDbfs' && key !== 'marginMs') throw new Error(`${label}.${key}: clé inconnue`);
  }
  if (value.thresholdDbfs !== undefined) {
    const v = value.thresholdDbfs;
    if (typeof v !== 'number' || !Number.isFinite(v) || v > -20 || v < -120) {
      throw new Error(`${label}.thresholdDbfs: nombre entre -120 et -20 attendu`);
    }
    out.thresholdDbfs = v;
  }
  if (value.marginMs !== undefined) {
    const v = value.marginMs;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 500) {
      throw new Error(`${label}.marginMs: nombre entre 0 et 500 attendu`);
    }
    out.marginMs = v;
  }
  return out;
}

function parse(raw: unknown, label: string, partial: boolean): Partial<VoiceEdgeSettings> {
  if (!isRecord(raw)) throw new Error(`${label}: objet attendu`);
  for (const key of Object.keys(raw)) {
    if (!['head', 'tail', 'fadeMs'].includes(key)) throw new Error(`${label}.${key}: clé inconnue`);
  }
  const out: Partial<VoiceEdgeSettings> = {};
  if (raw.head !== undefined) out.head = checkSide(raw.head, `${label}.head`) as VoiceEdgeSide;
  if (raw.tail !== undefined) out.tail = checkSide(raw.tail, `${label}.tail`) as VoiceEdgeSide;
  if (raw.fadeMs !== undefined) {
    const v = raw.fadeMs;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 100) {
      throw new Error(`${label}.fadeMs: nombre entre 0 et 100 attendu`);
    }
    out.fadeMs = v;
  }
  if (!partial && (!out.head || !out.tail || out.fadeMs === undefined
    || out.head.thresholdDbfs === undefined || out.head.marginMs === undefined
    || out.tail.thresholdDbfs === undefined || out.tail.marginMs === undefined)) {
    throw new Error(`${label}: head, tail et fadeMs complets attendus`);
  }
  return out;
}

export function loadVoiceEdgeSettings(env: NodeJS.ProcessEnv = process.env): VoiceEdgeSettings {
  const base = parse(bundled, 'data/voice-edges.json', false) as VoiceEdgeSettings;
  const home = env.CODEBUDDY_HOME?.trim() || env.HOME?.trim() || homedir();
  const path = join(home, '.codebuddy', 'voice-edges.json');
  let content: string;
  try {
    content = readFileSync(path, 'utf8');
  } catch (error) {
    if (isMissingConfigFile(path, error)) return base;
    logger.warn(`Voice edges overlay ignored: ${path} (${(error as Error).message})`);
    return base;
  }
  try {
    const overlay = parse(JSON.parse(content), 'user overlay', true);
    return {
      head: { ...base.head, ...overlay.head },
      tail: { ...base.tail, ...overlay.tail },
      fadeMs: overlay.fadeMs ?? base.fadeMs,
    };
  } catch (error) {
    logger.warn(`Voice edges overlay ignored: ${path} (${(error as Error).message})`);
    return base;
  }
}
