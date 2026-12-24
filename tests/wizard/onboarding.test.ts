import { MODEL_DEFAULTS } from '../../src/config/model-defaults.js';
import { existsSync, readFileSync, rmSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';

vi.mock('os', async () => {
  const actual = await vi.importActual<typeof import('os')>('os');
  const homedir = () => process.env.CI_PORTABLE_WIN32_HOME === '1'
    ? process.env.USERPROFILE! : actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});
import {
  PROVIDER_ENV_MAP,
  PROVIDER_DEFAULT_MODEL,
  PROVIDER_GUIDES,
  buildRecommendedNextCommands,
  getProviderGuide,
  isInteractiveTerminal,
  NON_INTERACTIVE_ONBOARDING_MESSAGE,
  ONBOARDING_PHASES,
  renderOnboardingRoadmap,
  writeConfig,
  applyOnboardingProjectConfig,
  resolveOnboardingProjectDir,
  PROJECT_FOLDER_QUESTION,
  renderCapabilitiesFooter,
  persistProviderSelection,
  OnboardingResult,
} from '../../src/wizard/onboarding.js';
import { SettingsManager } from '../../src/utils/settings-manager.js';

describe('onboarding', () => {
  it('explains how to proceed when no interactive terminal is available', () => {
    expect(isInteractiveTerminal({ isTTY: false }, { isTTY: true })).toBe(false);
    expect(isInteractiveTerminal({ isTTY: true }, { isTTY: true })).toBe(true);
    expect(NON_INTERACTIVE_ONBOARDING_MESSAGE).toContain('buddy login');
    expect(NON_INTERACTIVE_ONBOARDING_MESSAGE).toContain('buddy doctor');
  });

  describe('PROVIDER_ENV_MAP', () => {
    it('should map grok to GROK_API_KEY', () => {
      expect(PROVIDER_ENV_MAP['grok']).toBe('GROK_API_KEY');
    });

    it('should map claude to ANTHROPIC_API_KEY', () => {
      expect(PROVIDER_ENV_MAP['claude']).toBe('ANTHROPIC_API_KEY');
    });

    it('should treat chatgpt as OAuth instead of an OPENAI_API_KEY setup', () => {
      expect(PROVIDER_ENV_MAP['chatgpt']).toBe('');
    });

    it('should have empty string for local providers', () => {
      expect(PROVIDER_ENV_MAP['ollama']).toBe('');
      expect(PROVIDER_ENV_MAP['lmstudio']).toBe('');
    });

    it('should onboard OpenAI and OpenRouter via their API keys', () => {
      expect(PROVIDER_ENV_MAP['openai']).toBe('OPENAI_API_KEY');
      expect(PROVIDER_ENV_MAP['openrouter']).toBe('OPENROUTER_API_KEY');
      expect(getProviderGuide('openai')).toMatchObject({ authMode: 'api-key' });
      expect(getProviderGuide('openrouter')).toMatchObject({ authMode: 'api-key' });
    });
  });

  describe('PROVIDER_DEFAULT_MODEL', () => {
    it('should have default models for all providers', () => {
      expect(PROVIDER_DEFAULT_MODEL['grok']).toBe('grok-3');
      expect(PROVIDER_DEFAULT_MODEL['claude']).toBe(MODEL_DEFAULTS.anthropic);
      expect(PROVIDER_DEFAULT_MODEL['chatgpt']).toBe('gpt-6-sol');
      expect(PROVIDER_DEFAULT_MODEL['gemini']).toBe(MODEL_DEFAULTS.google);
      expect(PROVIDER_DEFAULT_MODEL['ollama']).toBe('qwen3:8b');
    });
  });

  describe('Hermes-style phases', () => {
    it('defines the onboarding phases Code Buddy should walk through', () => {
      expect(ONBOARDING_PHASES.map((phase) => phase.id)).toEqual([
        'install',
        'provider',
        'first-chat',
        'session-resume',
        'next-layer',
      ]);
      expect(ONBOARDING_PHASES[1]?.hermesPhase).toContain('provider');
      expect(ONBOARDING_PHASES[3]?.codeBuddyAction).toContain('buddy --continue');
    });

    it('recommends ChatGPT OAuth commands before the first smoke prompt', () => {
      const commands = buildRecommendedNextCommands({
        provider: 'chatgpt',
        apiKey: '',
        model: 'gpt-5.5',
      });

      expect(getProviderGuide('chatgpt')).toMatchObject({
        authMode: 'oauth',
        setupCommand: 'buddy login',
        verifyCommand: 'buddy whoami',
      });
      expect(PROVIDER_GUIDES.slice(0, 2).map((guide) => guide.id)).toEqual([
        'chatgpt',
        'ollama',
      ]);
      expect(commands.slice(0, 2)).toEqual(['buddy login', 'buddy whoami']);
      expect(commands).toContain('buddy try');
      expect(commands).toContain('buddy --continue');
    });

    it('renders a roadmap with phases and provider-specific next commands', () => {
      const roadmap = renderOnboardingRoadmap({
        provider: 'ollama',
        apiKey: '',
        model: 'llama3',
      });

      expect(roadmap).toContain('Setup steps');
      expect(roadmap).not.toContain('Install and diagnose');
      expect(roadmap).toContain('ollama serve');
      expect(roadmap).toContain('buddy --continue');
    });
  });

  describe('writeConfig', () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = join(tmpdir(), `onboarding-test-${Date.now()}`);
    });

    afterEach(() => {
      try {
        rmSync(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      } catch {
        // ignore
      }
    });

    it('preserves unrelated project settings when onboarding again', () => {
      mkdirSync(tmpDir, { recursive: true });
      writeFileSync(join(tmpDir, 'config.json'), JSON.stringify({ security: { mode: 'suggest' }, custom: 'keep', ttsProvider: 'piper' }));
      writeConfig(tmpDir, { provider: 'ollama', apiKey: '', model: 'local-model', ttsEnabled: false });
      const saved = JSON.parse(readFileSync(join(tmpDir, 'config.json'), 'utf8'));
      expect(saved.security).toEqual({ mode: 'suggest' });
      expect(saved.custom).toBe('keep');
      expect(saved.ttsProvider).toBeUndefined();
    });

    it('does not overwrite an invalid existing project config', () => {
      mkdirSync(tmpDir, { recursive: true });
      const file = join(tmpDir, 'config.json');
      for (const content of ['broken json', '[]', 'null']) {
        writeFileSync(file, content);
        expect(() => writeConfig(tmpDir, { provider: 'ollama', apiKey: '', model: 'local', ttsEnabled: false })).toThrow();
        expect(readFileSync(file, 'utf8')).toBe(content);
      }
    });

    it('should write config.json with correct content', () => {
      const result: OnboardingResult = {
        provider: 'grok',
        apiKey: 'test-key',
        model: 'grok-3',
        ttsEnabled: false,
      };

      writeConfig(tmpDir, result);

      const config = JSON.parse(readFileSync(join(tmpDir, 'config.json'), 'utf-8'));
      expect(config.provider).toBe('grok');
      expect(config.model).toBe('grok-3');
      expect(config.authMode).toBe('api-key');
      expect(config.ttsEnabled).toBe(false);
      expect(config.ttsProvider).toBeUndefined();
      expect(config.onboarding.phases).toEqual(ONBOARDING_PHASES.map((phase) => phase.id));
      expect(config.onboarding.recommendedNextCommands).toContain('buddy doctor');
    });

    it('should include ttsProvider when tts is enabled', () => {
      const result: OnboardingResult = {
        provider: 'claude',
        apiKey: '',
        model: 'claude-sonnet-4-20250514',
        ttsEnabled: true,
        ttsProvider: 'edge-tts',
      };

      writeConfig(tmpDir, result);

      const config = JSON.parse(readFileSync(join(tmpDir, 'config.json'), 'utf-8'));
      expect(config.ttsEnabled).toBe(true);
      expect(config.ttsProvider).toBe('edge-tts');
    });

    it('should not include apiKey in config file', () => {
      const result: OnboardingResult = {
        provider: 'grok',
        apiKey: 'secret-key',
        model: 'grok-3',
        ttsEnabled: false,
      };

      writeConfig(tmpDir, result);

      const config = JSON.parse(readFileSync(join(tmpDir, 'config.json'), 'utf-8'));
      expect(config.apiKey).toBeUndefined();
    });

    it('writes chatgpt as an OAuth provider with login-first next steps', () => {
      const result: OnboardingResult = {
        provider: 'chatgpt',
        apiKey: '',
        model: 'gpt-5.5',
        ttsEnabled: false,
      };

      writeConfig(tmpDir, result);

      const config = JSON.parse(readFileSync(join(tmpDir, 'config.json'), 'utf-8'));
      expect(config.provider).toBe('chatgpt');
      expect(config.authMode).toBe('oauth');
      expect(config.onboarding.recommendedNextCommands.slice(0, 2)).toEqual([
        'buddy login',
        'buddy whoami',
      ]);
    });

    it('should create directory if it does not exist', () => {
      const nested = join(tmpDir, 'nested', 'dir');
      const result: OnboardingResult = {
        provider: 'ollama',
        apiKey: '',
        model: 'llama3',
        ttsEnabled: false,
      };

      writeConfig(nested, result);

      const config = JSON.parse(readFileSync(join(nested, 'config.json'), 'utf-8'));
      expect(config.provider).toBe('ollama');
    });
  });

  describe('persistProviderSelection', () => {
    it('does not leave grok catalog entries in an Ollama profile', async () => {
      const home = join(tmpdir(), `onboarding-home-${Date.now()}`);
      const previousHome = process.env.HOME;
      const previousUserProfile = process.env.USERPROFILE;
      process.env.HOME = home;
      process.env.USERPROFILE = home;
      (SettingsManager as unknown as { instance?: SettingsManager }).instance = undefined;
      try {
        await persistProviderSelection(getProviderGuide('ollama'), 'qwen3:4b-instruct', '');
        const saved = JSON.parse(readFileSync(join(home, '.codebuddy', 'user-settings.json'), 'utf-8'));
        expect(saved.provider).toBe('ollama');
        expect(saved.model).toBe('qwen3:4b-instruct');
        expect(saved.models).toEqual(['qwen3:4b-instruct']);
        expect(saved.models).not.toContain('grok-code-fast-1');
      } finally {
        if (previousUserProfile === undefined) delete process.env.USERPROFILE;
        else process.env.USERPROFILE = previousUserProfile;
        if (previousHome === undefined) delete process.env.HOME;
        else process.env.HOME = previousHome;
        (SettingsManager as unknown as { instance?: SettingsManager }).instance = undefined;
        rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      }
    });
  });

  describe('capabilities footer', () => {
    it('advertises Pocket TTS / ElevenLabs, not the retired edge-tts path', () => {
      const footer = renderCapabilitiesFooter();
      expect(footer).toMatch(/Pocket TTS|ElevenLabs/);
      expect(footer).not.toMatch(/edge-tts/);
    });
  });

  describe('project folder', () => {
    it('asks for a project folder and writes .codebuddy there, not only cwd', () => {
      expect(PROJECT_FOLDER_QUESTION).toMatch(/project folder/i);
      const cwd = join(tmpdir(), `onboarding-cwd-${Date.now()}`);
      const chosen = resolveOnboardingProjectDir('chosen-app', cwd);
      expect(chosen).toBe(join(cwd, 'chosen-app'));
      expect(resolveOnboardingProjectDir('', cwd)).toBe(cwd);

      const result: OnboardingResult = {
        provider: 'ollama',
        apiKey: '',
        model: 'qwen3:4b-instruct',
        ttsEnabled: false,
      };
      try {
        applyOnboardingProjectConfig(chosen, result);
        const written = join(chosen, '.codebuddy', 'config.json');
        expect(JSON.parse(readFileSync(written, 'utf-8')).provider).toBe('ollama');
        expect(existsSync(join(cwd, '.codebuddy', 'config.json'))).toBe(false);
      } finally {
        rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
      }
    });
  });
});
