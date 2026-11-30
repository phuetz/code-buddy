/**
 * Chasse aux bogues du 2026-11-09 — zone commandes-m-z.
 *
 * Défaut allégué : dans `checkProviderReadiness` (src/doctor/index.ts), la
 * branche « Ollama tourne mais aucun modèle Ollama n'est sélectionné » est
 * évaluée AVANT le calcul de `configured`, sans tenir compte d'un fournisseur
 * OAuth / clé API déjà configuré. Un utilisateur ChatGPT avec un Ollama local
 * est déclaré « Not ready to chat » et `doctor --fix` réécrit son fournisseur.
 *
 * Ce test affirme le comportement CORRECT : il doit échouer sur le code actuel.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { runDoctorChecks, runFixes } from '../../src/doctor/index.js';
import type { EnvironmentSnapshot } from '../../src/wizard/environment-detection.js';

vi.mock('child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('child_process')>(),
  execSync: vi.fn(() => ''),
  spawnSync: vi.fn(() => ({ status: 0, stdout: '', stderr: '' })),
}));

const { mockDetectEnvironment, mockSaveUserSettings, mockReadUserSettingsIfPresent } = vi.hoisted(
  () => ({
    mockDetectEnvironment: vi.fn(),
    mockSaveUserSettings: vi.fn(),
    mockReadUserSettingsIfPresent: vi.fn(),
  }),
);

vi.mock('../../src/wizard/environment-detection.js', () => ({
  detectEnvironment: mockDetectEnvironment,
}));

vi.mock('../../src/utils/settings-manager.js', () => ({
  getSettingsManager: () => ({
    saveUserSettings: mockSaveUserSettings,
    readUserSettingsIfPresent: mockReadUserSettingsIfPresent,
  }),
}));

// Mémoire disponible fixée : la sélection du modèle Ollama ne dépend plus de
// la machine qui exécute le test (sinon la branche pourrait ne pas être
// « fixable » sur un hôte chargé).
vi.mock('../../src/wizard/local-model-ranking.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/wizard/local-model-ranking.js')>();
  return { ...actual, availableMemoryBytes: () => 64 * 1024 ** 3 };
});

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const CHATGPT_PLUS_LOCAL_OLLAMA: EnvironmentSnapshot = {
  capabilities: [
    {
      id: 'chatgpt',
      label: 'ChatGPT subscription',
      kind: 'oauth',
      free: true,
      available: true,
      detail: 'signed in',
    },
    {
      id: 'ollama',
      label: 'Ollama',
      kind: 'local',
      free: true,
      available: true,
      detail: 'running - 1 model',
      models: ['qwen3:8b'],
      modelDetails: [{ name: 'qwen3:8b', sizeBytes: 5e9 }],
      baseURL: 'http://127.0.0.1:11434/v1',
    },
  ],
  ready: true,
};

describe('doctor — un fournisseur OAuth configuré prime sur un Ollama local non sélectionné', () => {
  let tmpDir: string;

  beforeEach(() => {
    vi.stubEnv('OLLAMA_HOST', undefined);
    vi.stubEnv('LMSTUDIO_HOST', undefined);
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chasse-doctor-ollama-'));
    mockSaveUserSettings.mockReset();
    mockDetectEnvironment.mockReset().mockResolvedValue(CHATGPT_PLUS_LOCAL_OLLAMA);
    mockReadUserSettingsIfPresent
      .mockReset()
      .mockReturnValue({ provider: 'chatgpt', model: 'gpt-5.5', defaultModel: 'gpt-5.5' });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  it('déclare « AI provider ready » = ok pour un utilisateur ChatGPT OAuth', async () => {
    const checks = await runDoctorChecks(tmpDir);
    const readiness = checks.find((c) => c.name === 'AI provider ready');

    expect(readiness).toBeDefined();
    expect({ status: readiness!.status, message: readiness!.message }).toEqual({
      status: 'ok',
      message: expect.any(String),
    });
    expect(readiness!.fixable).not.toBe(true);
  });

  it('doctor --fix ne réécrit pas le fournisseur ChatGPT vers Ollama', async () => {
    const checks = await runDoctorChecks(tmpDir);
    await runFixes(checks);

    expect(mockSaveUserSettings).not.toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'ollama' }),
    );
  });
});
