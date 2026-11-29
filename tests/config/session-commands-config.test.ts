import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  loadSessionCommandsConfig,
  parseSessionCommandsConfig,
  resetSessionCommandsWarningForTests,
  sessionCommandsOverlayPath,
} from '../../src/config/session-commands.js';
import bundled from '../../src/config/data/session-commands.json' with { type: 'json' };
import { logger } from '../../src/utils/logger.js';

let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'session-commands-'));
  resetSessionCommandsWarningForTests();
});

afterEach(() => {
  fs.rmSync(home, { recursive: true, force: true });
  vi.restoreAllMocks();
});

function writeOverlay(content: string): string {
  const file = sessionCommandsOverlayPath({ CODEBUDDY_HOME: home });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

describe('session-commands config', () => {
  it('livre les valeurs du JSON validé quand aucune surcharge n’existe', () => {
    expect(loadSessionCommandsConfig({ CODEBUDDY_HOME: home })).toEqual(bundled);
    expect(sessionCommandsOverlayPath({ CODEBUDDY_HOME: home })).toBe(path.join(home, '.codebuddy', 'session-commands.json'));
  });

  it('applique une surcharge partielle et garde le reste', () => {
    writeOverlay(JSON.stringify({ resume: { pickerLimit: 4 }, doctor: { ollamaTimeoutMs: 500 } }));
    const config = loadSessionCommandsConfig({ CODEBUDDY_HOME: home });
    expect(config.resume.pickerLimit).toBe(4);
    expect(config.resume.scanLimit).toBe(bundled.resume.scanLimit);
    expect(config.doctor.ollamaTimeoutMs).toBe(500);
    expect(config.doctor.providers).toEqual(bundled.doctor.providers);
  });

  it('refuse les clés inconnues, les types faux, les bornes incohérentes et les regex invalides', () => {
    expect(() => parseSessionCommandsConfig({ resume: { inconnu: 1 } })).toThrow(/Unknown/);
    expect(() => parseSessionCommandsConfig({ resume: { pickerLimit: '5' } })).toThrow(/number/);
    expect(() => parseSessionCommandsConfig({ resume: { pickerLimit: 0 } })).toThrow(/number/);
    expect(() => parseSessionCommandsConfig({ resume: { pickerLimit: 500 } })).toThrow(/pickerLimit/);
    expect(() => parseSessionCommandsConfig({ resume: { defaultNamePattern: '(' } })).toThrow();
    expect(() => parseSessionCommandsConfig({ doctor: { providers: [{ label: 'X', ids: ['x'] , env: 'X_KEY' }] } })).toThrow(/list/);
  });

  it('livre les ports Ollama et les hôtes de boucle locale, surchargeables et validés', () => {
    expect(bundled.doctor.ollamaPorts).toEqual([11434]);
    expect(bundled.doctor.loopbackHosts).toEqual(expect.arrayContaining(['127.0.0.1', 'localhost']));
    expect(parseSessionCommandsConfig({ doctor: { ollamaPorts: [11434, 8080] } }).doctor.ollamaPorts).toEqual([11434, 8080]);
    expect(() => parseSessionCommandsConfig({ doctor: { ollamaPorts: ['11434'] } })).toThrow();
    expect(() => parseSessionCommandsConfig({ doctor: { loopbackHosts: [] } })).toThrow();
  });

  it('avertit une seule fois et revient aux valeurs livrées quand la surcharge est invalide', () => {
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    writeOverlay('{ pas du json');
    expect(loadSessionCommandsConfig({ CODEBUDDY_HOME: home })).toEqual(bundled);
    expect(loadSessionCommandsConfig({ CODEBUDDY_HOME: home })).toEqual(bundled);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]?.[0])).toContain('refusée');
  });
});
