import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { reachyConfigSchema, startReachyProcess } from '../../src/sensory/reachy-process.js';

const directories: string[] = [];
const config = {
  python: '/usr/bin/python3', stateDir: '/data/test', realtimeUrl: 'ws://127.0.0.1:8765/v1/realtime',
  inputNode: 'cb-voice-bench-abcd-mic', outputNode: 'cb-voice-bench-abcd-out', tools: ['weather'],
};
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const dir of directories.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('Processus Reachy opt-in', () => {
  it('reste sans effet lorsque le drapeau est absent, même si la configuration est invalide', async () => {
    vi.stubEnv('CODEBUDDY_VOICE_REACHY', '');
    vi.stubEnv('CODEBUDDY_VOICE_REACHY_CONFIG', '/inexistant');
    await (await startReachyProcess('pas une URL'))();
  });

  it.each(['ws://exemple.test/realtime', 'wss://127.0.0.1/realtime', 'ws://127.0.0.1@exemple.test/', 'ws://0.0.0.0/'])(
    'refuse une destination audio hors contrat : %s', (realtimeUrl) => {
      expect(() => reachyConfigSchema.parse({ ...config, realtimeUrl })).toThrow();
    },
  );

  it('refuse les périphériques réels et les options non reconnues', () => {
    expect(() => reachyConfigSchema.parse({ ...config, inputNode: 'BRIO' })).toThrow();
    expect(() => reachyConfigSchema.parse({ ...config, outputNode: 'default' })).toThrow();
    expect(() => reachyConfigSchema.parse({ ...config, deployed: true })).toThrow();
  });

  it('choisit le moteur local par défaut et autorise un profil hébergé sans URL locale', () => {
    expect(reachyConfigSchema.parse(config).engine).toBe('local');
    const noUrl = { ...config, realtimeUrl: undefined };
    expect(() => reachyConfigSchema.parse(noUrl)).toThrow();
    expect(reachyConfigSchema.parse({ ...noUrl, engine: 'hosted' }).engine).toBe('hosted');
    expect(() => reachyConfigSchema.parse({ ...config, engine: 'deployed' })).toThrow();
  });

  it('accepte uniquement des noms PipeWire explicites dans le mode matériel', () => {
    const devices = { ...config, audioMode: 'devices', inputNode: 'alsa_input.usb-mic', outputNode: 'alsa_output.usb-audio' };
    expect(reachyConfigSchema.parse(devices).audioMode).toBe('devices');
    for (const inputNode of ['default', '0', '123', '--help', 'mic;id']) {
      expect(() => reachyConfigSchema.parse({ ...devices, inputNode })).toThrow();
    }
  });

  it.skipIf(process.platform !== 'linux')('refuse une surcharge hébergée sans jeton avant de créer le profil', async () => {
    const dir = await mkdtemp(join(process.cwd(), '_qa/reachy-test-'));
    directories.push(dir);
    const file = join(dir, 'config.json');
    await writeFile(file, JSON.stringify({ ...config, stateDir: dir }));
    vi.stubEnv('CODEBUDDY_VOICE_REACHY', 'true');
    vi.stubEnv('CODEBUDDY_VOICE_REACHY_CONFIG', file);
    vi.stubEnv('CODEBUDDY_VOICE_REACHY_ENGINE', 'hosted');
    vi.stubEnv('CODEBUDDY_VOICE_REACHY_HF_TOKEN', undefined);
    await expect(startReachyProcess('http://127.0.0.1:5799')).rejects.toThrow('CODEBUDDY_VOICE_REACHY_HF_TOKEN');
    expect(await readdir(dir)).toEqual(['config.json']);
  });

  it('transcrit en français par défaut et n’accepte qu’un code de langue ou « auto »', () => {
    expect(reachyConfigSchema.parse(config).transcriptionLanguage).toBe('fr');
    expect(reachyConfigSchema.parse({ ...config, transcriptionLanguage: 'auto' }).transcriptionLanguage).toBe('auto');
    for (const transcriptionLanguage of ['', 'FR', 'fr-FR', 'français', 'fr;rm']) {
      expect(() => reachyConfigSchema.parse({ ...config, transcriptionLanguage })).toThrow();
    }
  });

  it('nettoie son profil après un échec de création du processus et conserve le fichier utilisateur', async () => {
    const dir = await mkdtemp(join(process.cwd(), '_qa/reachy-test-'));
    directories.push(dir);
    const file = join(dir, 'config.json');
    const text = JSON.stringify({ ...config, python: '/executable-absent', stateDir: dir });
    await writeFile(file, text);
    vi.stubEnv('CODEBUDDY_VOICE_REACHY', 'true');
    vi.stubEnv('CODEBUDDY_VOICE_REACHY_CONFIG', file);
    await expect(startReachyProcess('http://127.0.0.1:5799')).rejects.toThrow();
    expect(await readdir(dir)).toEqual(['config.json']);
    expect(await readFile(file, 'utf8')).toBe(text);
  });

  it('refuse la surcharge réseau et le serveur distant avant tout démarrage', async () => {
    const dir = await mkdtemp(join(process.cwd(), '_qa/reachy-test-'));
    directories.push(dir);
    const file = join(dir, 'config.json');
    await writeFile(file, JSON.stringify(config));
    vi.stubEnv('CODEBUDDY_VOICE_REACHY', 'true');
    vi.stubEnv('CODEBUDDY_VOICE_REACHY_CONFIG', file);
    vi.stubEnv('CODEBUDDY_VOICE_REACHY_URL', 'ws://exemple.test');
    await expect(startReachyProcess('http://127.0.0.1:5799')).rejects.toThrow();
    await expect(startReachyProcess('http://0.0.0.0:5799')).rejects.toThrow();
    expect(await readdir(dir)).toEqual(['config.json']);
  });
});
