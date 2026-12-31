import fs from 'fs';
import path from 'path';
import os from 'os';
import { execSync } from 'child_process';
import { runDoctorChecks, runFixes } from '../../src/doctor/index.js';
import type { DoctorCheck, FixResult } from '../../src/doctor/index.js';
import type { EnvironmentSnapshot } from '../../src/wizard/environment-detection.js';

// Mock external commands so doctor checks don't depend on system state
vi.mock('child_process', () => ({
  execSync: vi.fn(() => ''),
  spawnSync: vi.fn(() => ({ status: 0, stdout: '', stderr: '' })),
}));

// VERIF3 T16 : la réparation `ollama pull` n'était couverte par aucun test.
// La sonde d'environnement et le gestionnaire de settings sont doublés pour
// rendre `checkProviderReadiness` déterministe (et pour ne jamais écrire dans
// le vrai user-settings.json).
const { mockDetectEnvironment, mockSaveUserSettings, mockReadUserSettingsIfPresent } = vi.hoisted(
  () => ({
    mockDetectEnvironment: vi.fn(),
    mockSaveUserSettings: vi.fn(),
    mockReadUserSettingsIfPresent: vi.fn(),
  })
);

vi.mock('../../src/wizard/environment-detection.js', () => ({
  detectEnvironment: mockDetectEnvironment,
}));

vi.mock('../../src/utils/settings-manager.js', () => ({
  getSettingsManager: () => ({
    saveUserSettings: mockSaveUserSettings,
    getUserSetting: () => undefined,
    getSavedBaseURL: () => 'https://api.x.ai/v1',
    readUserSettingsIfPresent: mockReadUserSettingsIfPresent,
  }),
}));

const EMPTY_ENVIRONMENT: EnvironmentSnapshot = { capabilities: [], ready: false };

const OLLAMA_WITHOUT_MODEL: EnvironmentSnapshot = {
  capabilities: [
    {
      id: 'ollama',
      label: 'Ollama',
      kind: 'local',
      free: true,
      available: true,
      detail: 'running - 0 models',
      models: [],
      baseURL: 'http://127.0.0.1:11434',
    },
  ],
  ready: false,
};

vi.mock('../../src/utils/logger.js', () => ({
  logger: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-fix-test-'));
}

function cleanupDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {
    // ignore cleanup errors
  }
}

describe('doctor --fix', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = makeTmpDir();
    vi.mocked(execSync).mockReset().mockReturnValue('');
    mockSaveUserSettings.mockReset();
    mockReadUserSettingsIfPresent.mockReset().mockReturnValue(undefined);
    mockDetectEnvironment.mockReset().mockResolvedValue(EMPTY_ENVIRONMENT);
  });

  afterEach(() => {
    cleanupDir(tmpDir);
  });

  it.each(['model', 'defaultModel'] as const)('identifies the missing %s field when the other tag is advertised', async (missing) => {
    const tag = 'qwen3:4b-instruct';
    mockDetectEnvironment.mockResolvedValue({
      ...OLLAMA_WITHOUT_MODEL,
      capabilities: [{
        ...OLLAMA_WITHOUT_MODEL.capabilities[0]!,
        baseURL: 'http://ollama.example.test:11434',
        models: [tag],
      }],
    });
    const present = missing === 'model' ? 'defaultModel' : 'model';
    mockReadUserSettingsIfPresent.mockReturnValue({ provider: 'ollama', [present]: tag });

    const checks = await runDoctorChecks(tmpDir);
    const readiness = checks.find((check) => check.name === 'AI provider ready');
    expect(readiness).toMatchObject({ status: 'warn', fixable: true });
    expect(readiness?.message).toContain(`settings field "${missing}" is missing`);
    expect(readiness?.message).not.toContain(`settings field "${present}"`);
  });

  describe('Ollama running without a model', () => {
    beforeEach(() => {
      mockDetectEnvironment.mockResolvedValue(OLLAMA_WITHOUT_MODEL);
    });

    it('should mark the missing Ollama model as fixable', async () => {
      const checks = await runDoctorChecks(tmpDir);
      const providerCheck = checks.find(c => c.name === 'AI provider ready');

      expect(providerCheck).toBeDefined();
      expect(providerCheck!.status).toBe('warn');
      expect(providerCheck!.fixable).toBe(true);
      expect(providerCheck!.message).toContain('qwen3:8b');
    });

    it('should pull the model with `ollama pull` then select it', async () => {
      const checks = await runDoctorChecks(tmpDir);
      const results = await runFixes(checks);

      // VERIF3 T16 : remplacer `ollama pull` par `ollama run` restait vert.
      expect(execSync).toHaveBeenCalledWith('ollama pull qwen3:8b', {
        stdio: 'inherit',
      });
      expect(mockSaveUserSettings).toHaveBeenCalledWith({
        provider: 'ollama',
        baseURL: 'http://127.0.0.1:11434',
        model: 'qwen3:8b',
        defaultModel: 'qwen3:8b',
      });
      // The list of models belongs to the user: a repair never replaces it.
      expect(mockSaveUserSettings.mock.calls[0]?.[0]).not.toHaveProperty('models');

      const selection = results.find(r => r.action === 'select-running-ollama');
      expect(selection).toBeDefined();
      expect(selection!.success).toBe(true);
      expect(selection!.message).toContain('qwen3:8b');
    });

    it('should report a failure and select nothing when the pull fails', async () => {
      vi.mocked(execSync).mockImplementation((command: string) => {
        if (String(command).startsWith('ollama pull')) {
          throw new Error('ollama introuvable');
        }
        return '';
      });

      const checks = await runDoctorChecks(tmpDir);
      const results = await runFixes(checks);

      const pullFix = results.find(r => r.action === 'pull-ollama-model');
      expect(pullFix).toBeDefined();
      expect(pullFix!.success).toBe(false);
      expect(pullFix!.message).toContain('Failed to pull qwen3:8b');
      expect(mockSaveUserSettings).not.toHaveBeenCalled();
    });
  });

  describe('Ollama running next to another saved provider', () => {
    afterEach(() => vi.unstubAllEnvs());

    it.each([[[]], [['qwen3:4b-instruct']]])('changes nothing when this terminal does not name Ollama (models: %s)', async (models) => {
      for (const name of ['OLLAMA_HOST', 'OLLAMA_BASE_URL', 'LMSTUDIO_HOST', 'CODEBUDDY_PROVIDER']) vi.stubEnv(name, '');
      mockDetectEnvironment.mockResolvedValue({ ...OLLAMA_WITHOUT_MODEL, capabilities: [{ ...OLLAMA_WITHOUT_MODEL.capabilities[0]!, models }] });
      mockReadUserSettingsIfPresent.mockReturnValue({ provider: 'grok', defaultModel: 'grok-4-latest' });
      const checks = await runDoctorChecks(tmpDir);
      const readiness = checks.find((check) => check.name === 'AI provider ready');
      expect(readiness).toMatchObject({ status: 'warn' });
      expect(readiness?.message).toContain('"grok" was detected; it stays selected');
      expect(readiness?.message).toContain('buddy provider use ollama');
      expect((await runFixes(checks)).map((fix) => fix.action)).not.toContain('select-running-ollama');
      expect(mockSaveUserSettings).not.toHaveBeenCalled();
      expect(execSync).not.toHaveBeenCalledWith(expect.stringContaining('ollama pull'), expect.anything());
    });

    it('keeps the pulled model for Ollama only', async () => {
      vi.stubEnv('CODEBUDDY_PROVIDER', 'ollama');
      mockDetectEnvironment.mockResolvedValue(OLLAMA_WITHOUT_MODEL);
      mockReadUserSettingsIfPresent.mockReturnValue({ provider: 'grok', providerModels: { vllm: 'served' } });
      await runFixes(await runDoctorChecks(tmpDir));
      expect(mockSaveUserSettings).toHaveBeenCalledWith({ providerModels: { vllm: 'served', ollama: 'qwen3:8b' } });
    });
  });

  describe('missing .codebuddy directory', () => {
    it('should detect missing .codebuddy directory as fixable', async () => {
      const checks = await runDoctorChecks(tmpDir);
      const dirCheck = checks.find(c => c.name === '.codebuddy directory');

      expect(dirCheck).toBeDefined();
      expect(dirCheck!.status).toBe('warn');
      expect(dirCheck!.fixable).toBe(true);
      expect(dirCheck!.fix).toBeInstanceOf(Function);
    });

    it('should create missing .codebuddy directory with --fix', async () => {
      const checks = await runDoctorChecks(tmpDir);
      const results = await runFixes(checks);

      const dirFix = results.find(r => r.action === 'create-codebuddy-dir');
      expect(dirFix).toBeDefined();
      expect(dirFix!.success).toBe(true);

      const codeBuddyDir = path.join(tmpDir, '.codebuddy');
      expect(fs.existsSync(codeBuddyDir)).toBe(true);
    });

    it('should not mark existing .codebuddy directory as fixable', async () => {
      fs.mkdirSync(path.join(tmpDir, '.codebuddy'), { recursive: true });

      const checks = await runDoctorChecks(tmpDir);
      const dirCheck = checks.find(c => c.name === '.codebuddy directory');

      expect(dirCheck).toBeDefined();
      expect(dirCheck!.status).toBe('ok');
      expect(dirCheck!.fixable).toBeFalsy();
    });
  });

  describe('stale lock files', () => {
    it('should detect stale lock files as fixable', async () => {
      const codeBuddyDir = path.join(tmpDir, '.codebuddy');
      fs.mkdirSync(codeBuddyDir, { recursive: true });

      // Create a lock file and set its mtime to 2 hours ago
      const lockFile = path.join(codeBuddyDir, 'test.lock');
      fs.writeFileSync(lockFile, 'lock');
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
      fs.utimesSync(lockFile, twoHoursAgo, twoHoursAgo);

      const checks = await runDoctorChecks(tmpDir);
      const lockCheck = checks.find(c => c.name === 'Stale lock files');

      expect(lockCheck).toBeDefined();
      expect(lockCheck!.status).toBe('warn');
      expect(lockCheck!.fixable).toBe(true);
      expect(lockCheck!.message).toContain('1 stale lock file');
    });

    it('should delete stale lock files with --fix', async () => {
      const codeBuddyDir = path.join(tmpDir, '.codebuddy');
      fs.mkdirSync(codeBuddyDir, { recursive: true });

      const lockFile = path.join(codeBuddyDir, 'test.lock');
      fs.writeFileSync(lockFile, 'lock');
      const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
      fs.utimesSync(lockFile, twoHoursAgo, twoHoursAgo);

      const checks = await runDoctorChecks(tmpDir);
      const results = await runFixes(checks);

      const lockFix = results.find(r => r.action === 'delete-stale-locks');
      expect(lockFix).toBeDefined();
      expect(lockFix!.success).toBe(true);
      expect(fs.existsSync(lockFile)).toBe(false);
    });

    it('should not mark recent lock files as stale', async () => {
      const codeBuddyDir = path.join(tmpDir, '.codebuddy');
      fs.mkdirSync(codeBuddyDir, { recursive: true });

      // Create a fresh lock file (current time)
      const lockFile = path.join(codeBuddyDir, 'fresh.lock');
      fs.writeFileSync(lockFile, 'lock');

      const checks = await runDoctorChecks(tmpDir);
      const lockCheck = checks.find(c => c.name === 'Stale lock files');

      expect(lockCheck).toBeDefined();
      expect(lockCheck!.status).toBe('ok');
      expect(lockCheck!.fixable).toBeFalsy();
    });
  });

  describe('corrupted settings.json', () => {
    it('should detect corrupted settings.json as fixable', async () => {
      const codeBuddyDir = path.join(tmpDir, '.codebuddy');
      fs.mkdirSync(codeBuddyDir, { recursive: true });
      fs.writeFileSync(path.join(codeBuddyDir, 'settings.json'), '{invalid json!!!');

      const checks = await runDoctorChecks(tmpDir);
      const settingsCheck = checks.find(c => c.name === 'settings.json');

      expect(settingsCheck).toBeDefined();
      expect(settingsCheck!.status).toBe('error');
      expect(settingsCheck!.fixable).toBe(true);
      expect(settingsCheck!.message).toContain('corrupted');
    });

    it('should recreate corrupted settings.json with defaults', async () => {
      const codeBuddyDir = path.join(tmpDir, '.codebuddy');
      fs.mkdirSync(codeBuddyDir, { recursive: true });
      fs.writeFileSync(path.join(codeBuddyDir, 'settings.json'), '{bad json');

      const checks = await runDoctorChecks(tmpDir);
      const results = await runFixes(checks);

      const settingsFix = results.find(r => r.action === 'recreate-settings');
      expect(settingsFix).toBeDefined();
      expect(settingsFix!.success).toBe(true);

      const content = JSON.parse(
        fs.readFileSync(path.join(codeBuddyDir, 'settings.json'), 'utf-8')
      );
      expect(content.maxRounds).toBe(30);
      expect(content.autonomyLevel).toBe('confirm');
      expect(content.enableRAG).toBe(true);
    });
  });

  describe('settings.json schema migration', () => {
    it('should not flag current minimal project settings as fixable', async () => {
      const codeBuddyDir = path.join(tmpDir, '.codebuddy');
      fs.mkdirSync(codeBuddyDir, { recursive: true });
      fs.writeFileSync(
        path.join(codeBuddyDir, 'settings.json'),
        JSON.stringify({ model: 'grok-3', thinkingLevel: 'high' })
      );

      const checks = await runDoctorChecks(tmpDir);
      const schemaCheck = checks.find(c => c.name === 'settings.json schema');

      expect(schemaCheck).toBeUndefined();
    });

    it('should migrate legacy maxToolRounds while preserving existing values', async () => {
      const codeBuddyDir = path.join(tmpDir, '.codebuddy');
      fs.mkdirSync(codeBuddyDir, { recursive: true });
      fs.writeFileSync(
        path.join(codeBuddyDir, 'settings.json'),
        JSON.stringify({ model: 'grok-3', maxToolRounds: 400, customKey: 'keep-me' })
      );

      const checks = await runDoctorChecks(tmpDir);
      const schemaCheck = checks.find(c => c.name === 'settings.json schema');
      expect(schemaCheck).toBeDefined();
      expect(schemaCheck!.status).toBe('warn');
      expect(schemaCheck!.fixable).toBe(true);

      const results = await runFixes(checks);

      const migrateFix = results.find(r => r.action === 'migrate-settings-schema');
      expect(migrateFix).toBeDefined();
      expect(migrateFix!.success).toBe(true);

      const content = JSON.parse(
        fs.readFileSync(path.join(codeBuddyDir, 'settings.json'), 'utf-8')
      );
      // Existing value preserved
      expect(content.model).toBe('grok-3');
      expect(content.customKey).toBe('keep-me');
      // Legacy value migrated
      expect(content.maxRounds).toBe(400);
      expect(content.maxToolRounds).toBeUndefined();
    });
  });

  describe('profile permission portability', () => {
    it.each(['linux', 'win32'])('interprets profile mode bits only on POSIX (%s)', async (platform) => {
      const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!;
      const profile = path.join(tmpDir, '.codebuddy');
      fs.mkdirSync(profile, { recursive: true });
      fs.chmodSync(profile, 0o777);
      vi.stubEnv('HOME', tmpDir);
      vi.stubEnv('USERPROFILE', tmpDir);
      Object.defineProperty(process, 'platform', { ...descriptor, value: platform });
      try {
        const checks = await runDoctorChecks(tmpDir);
        const permissions = checks.find(check => check.name === 'Profile permissions');
        expect(permissions).toBeDefined();
        expect(permissions!.status).toBe(platform === 'win32' ? 'ok' : 'warn');
        expect(Boolean(permissions!.fixable)).toBe(platform !== 'win32');
        if (platform === 'win32') {
          expect(permissions!.message).toContain('writable');
          expect(permissions!.message).not.toMatch(/chmod|world-writable|mode /);
          expect(await runFixes([permissions!])).toEqual([]);
        }
      } finally {
        Object.defineProperty(process, 'platform', descriptor);
        vi.unstubAllEnvs();
      }
    });
  });

  describe('non-fixable checks', () => {
    it('should not attempt to fix non-fixable checks', async () => {
      // With .codebuddy existing, most config checks are non-fixable
      const codeBuddyDir = path.join(tmpDir, '.codebuddy');
      fs.mkdirSync(codeBuddyDir, { recursive: true });
      fs.writeFileSync(
        path.join(codeBuddyDir, 'settings.json'),
        JSON.stringify({ model: 'grok-code-fast-1', maxRounds: 30, thinkingLevel: 'high' })
      );

      const checks = await runDoctorChecks(tmpDir);
      const results = await runFixes(checks);

      // With everything healthy, no fixes should be attempted
      expect(results.length).toBe(0);
    });
  });

  describe('diagnostic-only mode (without --fix)', () => {
    it('should detect issues but not fix them when runFixes is not called', async () => {
      // No .codebuddy directory
      const checks = await runDoctorChecks(tmpDir);
      const dirCheck = checks.find(c => c.name === '.codebuddy directory');

      expect(dirCheck!.status).toBe('warn');
      expect(dirCheck!.fixable).toBe(true);

      // Verify .codebuddy was NOT created (no fix ran)
      expect(fs.existsSync(path.join(tmpDir, '.codebuddy'))).toBe(false);
    });
  });

  describe('fix failure reporting', () => {
    it('should report failure gracefully when fix throws', async () => {
      const failingCheck: DoctorCheck = {
        name: 'Test check',
        status: 'error',
        message: 'broken',
        fixable: true,
        fix: async () => {
          throw new Error('Permission denied');
        },
      };

      const results = await runFixes([failingCheck]);

      expect(results.length).toBe(1);
      expect(results[0].success).toBe(false);
      expect(results[0].message).toContain('Permission denied');
    });

    it('should report failure from fix function itself', async () => {
      const failingCheck: DoctorCheck = {
        name: 'Test check',
        status: 'error',
        message: 'broken',
        fixable: true,
        fix: async (): Promise<FixResult> => ({
          success: false,
          message: 'Could not write file',
          action: 'test-fix',
        }),
      };

      const results = await runFixes([failingCheck]);

      expect(results.length).toBe(1);
      expect(results[0].success).toBe(false);
      expect(results[0].message).toBe('Could not write file');
    });
  });

  describe('runFixes edge cases', () => {
    it('should skip checks without fixable flag', async () => {
      const checks: DoctorCheck[] = [
        { name: 'Check 1', status: 'ok', message: 'fine' },
        { name: 'Check 2', status: 'warn', message: 'warning but not fixable' },
      ];

      const results = await runFixes(checks);
      expect(results.length).toBe(0);
    });

    it('should skip checks with fixable=true but no fix function', async () => {
      const checks: DoctorCheck[] = [
        { name: 'Check 1', status: 'warn', message: 'fixable but no fn', fixable: true },
      ];

      const results = await runFixes(checks);
      expect(results.length).toBe(0);
    });
  });
});
