/**
 * Banc de la première heure v2 (19/10) : au premier lancement, l'utilisateur
 * lisait `[2026-10-19T15:43:06.279Z] ❌ ERROR ❌ No AI provider configured.` —
 * une icône répétée (le message porte déjà la sienne) et un horodatage UTC
 * ISO dans son terminal. Sur un terminal, la ligne garde son niveau mais
 * perd l'horodatage (sauf LOG_TIMESTAMPS=true) ; hors terminal (fichier,
 * tube, CI), l'horodatage reste.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Logger } from '../../src/utils/logger.js';

const ISO = /\[\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\]/;

describe('logger output on a user terminal', () => {
  let lines: string[];
  let originalIsTTY: boolean | undefined;

  beforeEach(() => {
    lines = [];
    vi.spyOn(console, 'error').mockImplementation((line: unknown) => { lines.push(String(line)); });
    originalIsTTY = process.stderr.isTTY;
    vi.stubEnv('LOG_TIMESTAMPS', '');
  });

  afterEach(() => {
    Object.defineProperty(process.stderr, 'isTTY', { value: originalIsTTY, configurable: true });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function setTTY(value: boolean): void {
    Object.defineProperty(process.stderr, 'isTTY', { value, configurable: true });
  }

  it('does not repeat the level icon a message already starts with', () => {
    setTTY(true);
    new Logger({ silent: false, enableColors: true }).error('❌ No AI provider configured.');
    expect(lines).toHaveLength(1);
    expect(lines[0]!.match(/❌/g)).toHaveLength(1);
    expect(lines[0]).not.toMatch(/ERROR/);
    expect(lines[0]!.trim()).toBe('❌ No AI provider configured.');
  });

  it('keeps the icon when the message does not carry one', () => {
    setTTY(true);
    new Logger({ silent: false, enableColors: true }).error('Disk full');
    expect(lines[0]).toMatch(/❌ ERROR/);
  });

  it('omits the ISO UTC timestamp on an interactive terminal', () => {
    setTTY(true);
    new Logger({ silent: false, enableColors: true }).warn('compact tool ceiling');
    expect(lines[0]).not.toMatch(ISO);
    expect(lines[0]).toContain('compact tool ceiling');
  });

  it('keeps timestamps when stderr is not a terminal', () => {
    setTTY(false);
    new Logger({ silent: false }).warn('piped');
    expect(lines[0]).toMatch(ISO);
  });

  it('LOG_TIMESTAMPS=true restores them on a terminal', () => {
    setTTY(true);
    vi.stubEnv('LOG_TIMESTAMPS', 'true');
    new Logger({ silent: false }).info('asked for');
    expect(lines[0]).toMatch(ISO);
  });
});
