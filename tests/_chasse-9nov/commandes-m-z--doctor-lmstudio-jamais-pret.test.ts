/**
 * Chasse aux bogues du 2026-11-09 — zone commandes-m-z.
 *
 * Défaut allégué : dans `checkProviderReadiness` (src/doctor/index.ts),
 * `configured = oauthOrKey || ((envLocal || onboardedLocal) && ollamaModels > 0)`
 * n'accepte un fournisseur local que si OLLAMA sert des modèles. Un utilisateur
 * onboardé sur LM Studio (provider 'lmstudio', LM Studio servant un modèle,
 * aucun Ollama) est déclaré « no provider configured — run `buddy onboard` »,
 * et `buddy doctor` sort en code 1.
 *
 * Ce test affirme le comportement CORRECT : il doit échouer sur le code actuel.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { runDoctorChecks } from '../../src/doctor/index.js';
import type { EnvironmentSnapshot } from '../../src/wizard/environment-detection.js';
import { removeTestDir } from '../helpers/tmp.js';

vi.mock('child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('child_process')>(),
  execSync: vi.fn(() => ''),
  spawnSync: vi.fn(() => ({ status: 0, stdout: '', stderr: '' })),
}));

const { mockDetectEnvironment, mockReadUserSettingsIfPresent } = vi.hoisted(() => ({
  mockDetectEnvironment: vi.fn(),
  mockReadUserSettingsIfPresent: vi.fn(),
}));

vi.mock('../../src/wizard/environment-detection.js', () => ({
  detectEnvironment: mockDetectEnvironment,
}));

vi.mock('../../src/utils/settings-manager.js', () => ({
  getSettingsManager: () => ({
    saveUserSettings: vi.fn(),
    readUserSettingsIfPresent: mockReadUserSettingsIfPresent,
  }),
}));

// Aucune validation live de clé : pas de réseau, quelle que soit l'env appelante.
vi.mock('../../src/doctor/llm-key-check.js', () => ({
  checkLlmKeysLive: vi.fn(async () => []),
}));

vi.mock('../../src/utils/logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const LMSTUDIO = {
  id: 'lmstudio',
  label: 'LM Studio (local, $0)',
  kind: 'local' as const,
  free: true,
  available: true,
  detail: 'running · 1 model',
  models: ['qwen2.5-coder-32b'],
  baseURL: 'http://localhost:1234/v1',
};

// Ce que detectEnvironment renvoie réellement dans ce cas : LM Studio est
// la voie recommandée et l'instantané est « ready ».
const LMSTUDIO_ONLY: EnvironmentSnapshot = {
  capabilities: [
    {
      id: 'ollama',
      label: 'Ollama (local, $0)',
      kind: 'local',
      free: true,
      available: false,
      detail: 'not running',
      baseURL: 'http://127.0.0.1:11434/v1',
    },
    LMSTUDIO,
  ],
  recommendedFree: LMSTUDIO,
  recommended: LMSTUDIO,
  ready: true,
};

describe('doctor — un utilisateur onboardé sur LM Studio est prêt', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chasse-doctor-lmstudio-'));
    vi.stubEnv('OLLAMA_HOST', '');
    vi.stubEnv('LMSTUDIO_HOST', '');
    mockDetectEnvironment.mockReset().mockResolvedValue(LMSTUDIO_ONLY);
    mockReadUserSettingsIfPresent.mockReset().mockReturnValue({
      provider: 'lmstudio',
      model: 'qwen2.5-coder-32b',
      defaultModel: 'qwen2.5-coder-32b',
      baseURL: 'http://localhost:1234/v1',
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    removeTestDir(tmpDir);
  });

  it.each(['lmstudio', 'lm-studio'])('déclare « AI provider ready » = ok quand LM Studio sert le modèle enregistré (%s)', async (provider) => {
    mockReadUserSettingsIfPresent.mockReturnValue({ ...mockReadUserSettingsIfPresent(), provider });
    const checks = await runDoctorChecks(tmpDir, { noSubprocess: true });
    const readiness = checks.find((c) => c.name === 'AI provider ready');

    // Preuve du câblage : la sonde doublée et les réglages doublés ont bien été lus.
    expect(mockDetectEnvironment).toHaveBeenCalled();
    expect(mockReadUserSettingsIfPresent).toHaveBeenCalled();
    expect(readiness).toBeDefined();
    expect({ status: readiness!.status, message: readiness!.message }).toEqual({
      status: 'ok',
      message: expect.stringContaining('LM Studio'),
    });
  });
});
