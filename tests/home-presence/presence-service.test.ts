import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PresenceService,
  distanceM,
  loadHomeZone,
  type HomeZone,
} from '../../src/home-presence/index.js';

// Maison FICTIVE : place Bellecour, Lyon (lieu public, pas un domicile).
const HOME: HomeZone = { lat: 45.7578, lon: 4.832, radiusM: 150 };
const T0 = Date.parse('2026-10-26T18:00:00Z');
const MIN = 60_000;

function at(dLat: number, minutes: number, accuracyM = 20) {
  return {
    lat: HOME.lat + dLat,
    lon: HOME.lon,
    accuracyM,
    capturedAt: T0 + minutes * MIN,
    expiresAt: T0 + (minutes + 240) * MIN,
  };
}

describe('distanceM', () => {
  it('mesure environ 111 m pour 0,001° de latitude', () => {
    const d = distanceM(HOME, { lat: HOME.lat + 0.001, lon: HOME.lon });
    expect(d).toBeGreaterThan(110);
    expect(d).toBeLessThan(112);
  });
});

describe('PresenceService', () => {
  it('commence à « inconnu » : sans signal, pas à la maison', () => {
    const s = new PresenceService({ zone: HOME });
    expect(s.getState(T0).state).toBe('inconnu');
  });

  it('passe à la maison sur une position précise dans la zone', () => {
    const s = new PresenceService({ zone: HOME });
    s.observePosition(at(0.0005, 0), T0);
    expect(s.getState(T0).state).toBe('home');
  });

  it('ignore une position trop imprécise pour trancher', () => {
    const s = new PresenceService({ zone: HOME });
    s.observePosition(at(0.0005, 0, 2_000), T0);
    expect(s.getState(T0).state).toBe('inconnu');
  });

  it('hystérésis : la bande entre le rayon et la marge ne fait pas basculer', () => {
    const s = new PresenceService({ zone: HOME, dwellMs: 2 * MIN });
    s.observePosition(at(0.0005, 0), T0);
    // ~222 m : hors du rayon (150 m) mais dans la marge de sortie (150 + 100 m).
    for (let m = 1; m <= 10; m++) s.observePosition(at(0.002, m), T0 + m * MIN);
    expect(s.getState(T0 + 10 * MIN).state).toBe('home');
  });

  it('hystérésis : il faut une sortie confirmée pendant la durée minimale', () => {
    const s = new PresenceService({ zone: HOME, dwellMs: 2 * MIN });
    s.observePosition(at(0.0005, 0), T0);
    s.observePosition(at(0.02, 1), T0 + MIN); // 2,2 km, premier relevé dehors
    expect(s.getState(T0 + MIN).state).toBe('home');
    s.observePosition(at(0.0005, 2), T0 + 2 * MIN); // revient dans la zone : sortie annulée
    s.observePosition(at(0.02, 3), T0 + 3 * MIN);
    expect(s.getState(T0 + 3 * MIN).state).toBe('home');
    s.observePosition(at(0.02, 5), T0 + 5 * MIN); // dehors depuis 2 min
    expect(s.getState(T0 + 5 * MIN).state).toBe('away');
  });

  it('retombe à « inconnu » quand le signal vieillit', () => {
    const s = new PresenceService({ zone: HOME, staleMs: 20 * MIN });
    s.observePosition(at(0.0005, 0), T0);
    expect(s.getState(T0 + 19 * MIN).state).toBe('home');
    expect(s.getState(T0 + 21 * MIN).state).toBe('inconnu');
  });

  it("retombe à « inconnu » à l'expiration de la position partagée", () => {
    const s = new PresenceService({ zone: HOME, staleMs: 60 * MIN });
    s.observePosition({ ...at(0.0005, 0), expiresAt: T0 + 10 * MIN }, T0);
    expect(s.getState(T0 + 11 * MIN).state).toBe('inconnu');
  });

  it("retombe à « inconnu » quand le partage s'arrête", () => {
    const s = new PresenceService({ zone: HOME });
    s.observePosition(at(0.0005, 0), T0);
    s.clearSource('location', T0 + MIN);
    expect(s.getState(T0 + MIN).state).toBe('inconnu');
  });

  it('accepte un signal bmp.presence calculé dans le téléphone', () => {
    const s = new PresenceService({});
    s.observeSignal('home', 'phone', T0, T0);
    expect(s.getState(T0)).toMatchObject({ state: 'home', source: 'phone' });
  });

  it('sans zone saisie, une position ne dit rien', () => {
    const s = new PresenceService({});
    s.observePosition(at(0, 0), T0);
    expect(s.getState(T0).state).toBe('inconnu');
  });

  it('ne garde AUCUNE coordonnée, seulement la dernière valeur', () => {
    const s = new PresenceService({ zone: HOME });
    s.observePosition(at(0.0005, 0), T0);
    s.observePosition(at(0.02, 1), T0 + MIN);
    const dump = JSON.stringify(s.snapshot());
    expect(dump).not.toContain(String(HOME.lat + 0.02));
    expect(dump).not.toContain('45.7');
    expect(dump).not.toMatch(/"lat"|"lon"/);
  });
});

describe('loadHomeZone', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cb-presence-zone-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('lit la zone maison saisie dans lieux.json', () => {
    const f = join(dir, 'lieux.json');
    writeFileSync(f, JSON.stringify({ maison: { lat: 45.7578, lon: 4.832, rayonM: 150 } }));
    chmodSync(f, 0o600);
    expect(loadHomeZone(f)).toEqual({ ok: true, zone: { lat: 45.7578, lon: 4.832, radiusM: 150 } });
  });

  it('fichier absent : pas de zone (donc jamais « à la maison » par la position)', () => {
    expect(loadHomeZone(join(dir, 'absent.json'))).toEqual({ ok: false, reason: 'absent' });
  });

  it('refuse une zone invalide', () => {
    const f = join(dir, 'lieux.json');
    writeFileSync(f, JSON.stringify({ maison: { lat: 123, lon: 4.8, rayonM: 150 } }));
    chmodSync(f, 0o600);
    expect(loadHomeZone(f)).toEqual({ ok: false, reason: 'invalide' });
  });

  it.skipIf(process.platform === 'win32')(
    'refuse un fichier lisible par les autres (mode POSIX ≠ 0600)',
    () => {
      const f = join(dir, 'lieux.json');
      writeFileSync(f, JSON.stringify({ maison: { lat: 45.7578, lon: 4.832, rayonM: 150 } }));
      chmodSync(f, 0o644);
      expect(loadHomeZone(f)).toEqual({ ok: false, reason: 'permissions' });
    }
  );
});
