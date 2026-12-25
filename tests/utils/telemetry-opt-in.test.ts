/**
 * Télémétrie : défaut désactivé, DO_NOT_TRACK=1 prioritaire, opt-in explicite.
 * Ce fichier échoue sur l'ancien défaut `enabled: true` sans lecture de DO_NOT_TRACK.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  getTelemetryConfig,
  isTelemetryEnabled,
  resetTelemetryCache,
} from '../../src/utils/telemetry-config.js';
import { SettingsSchema } from '../../src/utils/config-validation/schema.js';
import { trustProjectFixtures } from '../helpers/project-trust.js';

// Les réglages d'un projet ne comptent que dans un dossier approuvé.
trustProjectFixtures();

describe('telemetry opt-in (défaut désactivé)', () => {
  const originalCwd = process.cwd();
  let dir = '';

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-telemetry-opt-in-'));
    process.chdir(dir);
    delete process.env.DO_NOT_TRACK;
    resetTelemetryCache();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    delete process.env.DO_NOT_TRACK;
    resetTelemetryCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('is disabled by default when no settings file exists', () => {
    const config = getTelemetryConfig();
    expect(config).toEqual({ enabled: false, level: 'none' });
    expect(isTelemetryEnabled()).toBe(false);
  });

  it('stays disabled when DO_NOT_TRACK=1 even if the saved config says on', () => {
    fs.mkdirSync(path.join(dir, '.codebuddy'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.codebuddy', 'settings.json'),
      JSON.stringify({ telemetry: { enabled: true, level: 'full' } }),
    );
    resetTelemetryCache();

    process.env.DO_NOT_TRACK = '1';
    expect(getTelemetryConfig()).toEqual({ enabled: true, level: 'full' });
    expect(isTelemetryEnabled()).toBe(false);
  });

  it('lets /telemetry on opt in, and DO_NOT_TRACK still wins afterwards', async () => {
    expect(isTelemetryEnabled()).toBe(false);

    const { handleTelemetry } = await import('../../src/commands/handlers/lightweight.js');
    const turnedOn = await handleTelemetry(['on']);
    expect(turnedOn.handled).toBe(true);
    expect(turnedOn.failed).toBeUndefined();
    expect(turnedOn.entry?.content).toMatch(/Telemetry enabled/);
    expect(isTelemetryEnabled()).toBe(true);
    expect(getTelemetryConfig()).toEqual({ enabled: true, level: 'full' });

    process.env.DO_NOT_TRACK = '1';
    expect(isTelemetryEnabled()).toBe(false);

    const status = await handleTelemetry(['status']);
    expect(status.entry?.content).toMatch(/Enabled: no/);
    expect(status.entry?.content).toMatch(/DO_NOT_TRACK=1/);
  });

  it('accepts the telemetry block in the strict project settings schema', () => {
    const parsed = SettingsSchema.safeParse({
      telemetry: { enabled: true, level: 'full' },
    });
    expect(parsed.success).toBe(true);
    expect(SettingsSchema.safeParse({}).success).toBe(true);
  });

  it('does not create a persistent installation id without an explicit opt-in', () => {
    const idPath = path.join(os.homedir(), '.codebuddy', 'installation-id');
    const existed = fs.existsSync(idPath);

    getTelemetryConfig();
    isTelemetryEnabled();

    expect(fs.existsSync(idPath)).toBe(existed);
    expect(existed).toBe(false);
  });
});
