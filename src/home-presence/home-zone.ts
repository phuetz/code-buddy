/**
 * Home zone — the circle the user types himself into a local 0600 file
 * (`~/.codebuddy/lieux.json`, outside any repository). No real coordinate ever
 * lives in code, tests or commits: tests use a fictitious point in Lyon.
 *
 * File format (French keys, written by hand):
 *   { "maison": { "lat": 45.7578, "lon": 4.832, "rayonM": 150 } }
 */
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export interface HomeZone {
  lat: number;
  lon: number;
  radiusM: number;
}

export type HomeZoneLoad =
  | { ok: true; zone: HomeZone }
  | { ok: false; reason: 'absent' | 'permissions' | 'invalide' };

const EARTH_RADIUS_M = 6_371_000;
const MIN_RADIUS_M = 30;
const MAX_RADIUS_M = 5_000;

export function defaultPlacesPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODEBUDDY_PRESENCE_PLACES?.trim() || join(homedir(), '.codebuddy', 'lieux.json');
}

/** Great-circle distance in metres (haversine). */
export function distanceM(
  a: { lat: number; lon: number },
  b: { lat: number; lon: number }
): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLon = (b.lon - a.lon) * rad;
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

function isLatLon(lat: unknown, lon: unknown): lat is number {
  return (
    typeof lat === 'number' &&
    typeof lon === 'number' &&
    Number.isFinite(lat) &&
    Number.isFinite(lon) &&
    Math.abs(lat) <= 90 &&
    Math.abs(lon) <= 180
  );
}

/**
 * Read the home zone. A file readable by group/others is refused on POSIX:
 * the home position is the most sensitive datum of the whole feature.
 */
export function loadHomeZone(path: string = defaultPlacesPath()): HomeZoneLoad {
  let raw: string;
  try {
    if (process.platform !== 'win32' && (statSync(path).mode & 0o077) !== 0) {
      return { ok: false, reason: 'permissions' };
    }
    raw = readFileSync(path, 'utf8');
  } catch {
    return { ok: false, reason: 'absent' };
  }
  try {
    const maison = (JSON.parse(raw) as { maison?: Record<string, unknown> }).maison;
    const lat = maison?.lat;
    const lon = maison?.lon;
    const radiusM = maison?.rayonM;
    if (
      !isLatLon(lat, lon) ||
      typeof radiusM !== 'number' ||
      !Number.isFinite(radiusM) ||
      radiusM < MIN_RADIUS_M ||
      radiusM > MAX_RADIUS_M
    ) {
      return { ok: false, reason: 'invalide' };
    }
    return { ok: true, zone: { lat, lon: lon as number, radiusM } };
  } catch {
    return { ok: false, reason: 'invalide' };
  }
}
