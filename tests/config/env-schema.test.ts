/**
 * Tests for Environment Variable Schema & Validation
 *
 * Covers:
 * - Schema completeness (known env vars are defined)
 * - Validation logic (missing required, invalid types, out-of-range)
 * - Default values
 * - Sensitive value masking
 * - getEnvSummary() output format
 */

import {
  ENV_SCHEMA,
  validateEnv,
  getEnvSummary,
  maskValue,
  getEnvDef,
} from '../../src/config/env-schema';

describe('ENV_SCHEMA', () => {
  it('should define all well-known environment variables', () => {
    const names = ENV_SCHEMA.map(d => d.name);

    // Core
    expect(names).toContain('GROK_API_KEY');
    expect(names).toContain('GROK_BASE_URL');
    expect(names).toContain('GROK_MODEL');
    expect(names).toContain('YOLO_MODE');
    expect(names).toContain('MAX_COST');
    expect(names).toContain('MORPH_API_KEY');
    expect(names).toContain('CODEBUDDY_MAX_TOKENS');
    expect(names).toContain('GROK_FORCE_TOOLS');
    expect(names).toContain('GROK_CONVERT_TOOL_MESSAGES');
    expect(names).toContain('CODEBUDDY_FALLBACK_PROVIDERS');
    expect(names).toContain('CODEBUDDY_PROVIDER_FALLBACK');
    expect(names).toContain('CODEBUDDY_LISA_SELFIE_CACHE_DIR');
    expect(names).toContain('CODEBUDDY_LISA_SELFIE_CACHE_MAX');
    expect(names).toContain('CODEBUDDY_LISA_SELFIE_REFILL');
    expect(names).toContain('CODEBUDDY_FALLBACK_CHAIN');
    expect(names).toContain('CODEBUDDY_MEMORY_ENFORCE_LIMITS');
    expect(names).toContain('CODEBUDDY_MEMORY_PROJECT_CHAR_LIMIT');
    expect(names).toContain('CODEBUDDY_MEMORY_USER_CHAR_LIMIT');
    expect(names).toContain('CODEBUDDY_MEMORY_SECURITY_SCAN');
    expect(names).toContain('CODEBUDDY_MEMORY_REJECT_DUPLICATES');
    expect(names).toContain('CODEBUDDY_MEMORY_AUTO_PROPOSE');
    expect(names).toContain('CODEBUDDY_AUXILIARY_PROVIDER');
    expect(names).toContain('CODEBUDDY_AUXILIARY_VISION_PROVIDER');
    expect(names).toContain('AUXILIARY_VISION_MODEL');
    expect(names).toContain('CODEBUDDY_AUXILIARY_COMPRESSION_PROVIDER');
    expect(names).toContain('CODEBUDDY_LM_RESIZER');
    expect(names).toContain('CODEBUDDY_LM_RESIZER_BIN');
    expect(names).toContain('CODEBUDDY_LM_RESIZER_STORE');
    expect(names).toContain('CODEBUDDY_LM_RESIZER_URL');
    expect(names).toContain('CODEBUDDY_LM_RESIZER_TOKEN_FILE');
    expect(names).toContain('CODEBUDDY_LM_RESIZER_SERVER_TOKEN');

    // Provider
    expect(names).toContain('OPENAI_API_KEY');
    expect(names).toContain('ANTHROPIC_API_KEY');
    expect(names).toContain('GOOGLE_API_KEY');
    expect(names).toContain('GEMINI_API_KEY');
    expect(names).toContain('NOVITA_API_KEY');
    expect(names).toContain('GLM_API_KEY');
    expect(names).toContain('KIMI_API_KEY');
    expect(names).toContain('DASHSCOPE_API_KEY');
    expect(names).toContain('HF_TOKEN');
    expect(names).toContain('NVIDIA_API_KEY');
    expect(names).toContain('AZURE_OPENAI_ENDPOINT');
    expect(names).toContain('AZURE_OPENAI_API_KEY');
    expect(names).toContain('AZURE_OPENAI_AD_TOKEN');
    expect(names).toContain('AWS_BEDROCK_REGION');
    expect(names).toContain('AWS_ACCESS_KEY_ID');
    expect(names).toContain('AWS_SECRET_ACCESS_KEY');
    expect(names).toContain('GITHUB_COPILOT_TOKEN');
    expect(names).toContain('ELEVENLABS_API_KEY');

    // Search
    expect(names).toContain('BRAVE_API_KEY');
    expect(names).toContain('EXA_API_KEY');
    expect(names).toContain('PERPLEXITY_API_KEY');
    expect(names).toContain('OPENROUTER_API_KEY');
    expect(names).toContain('PERPLEXITY_MODEL');

    // Server
    expect(names).toContain('PORT');
    expect(names).toContain('HOST');
    expect(names).toContain('JWT_EXPIRATION');

    // Security
    expect(names).toContain('JWT_SECRET');
    expect(names).toContain('SECURITY_MODE');

    // Debug
    expect(names).toContain('DEBUG');
    expect(names).toContain('GROK_DEBUG');
    expect(names).toContain('CACHE_TRACE');
    expect(names).toContain('PERF_TIMING');
    expect(names).toContain('LOG_LEVEL');

    // Voice
    expect(names).toContain('PICOVOICE_ACCESS_KEY');

    // Display
    expect(names).toContain('NO_COLOR');

    // Documented feature switches surfaced in `buddy config get`
    expect(names).toContain('CODEBUDDY_FLEET_MAX_CONCURRENCY');
    expect(names).toContain('CODEBUDDY_TTS_SHORT_MAX_CHARS');
    expect(names).toContain('CODEBUDDY_LLM_EXTRA_HEADERS');
    expect(names).toContain('CODEBUDDY_PROMPT_COMPACT');
    expect(names).toContain('CODEBUDDY_SYSTEM_VITALS_EVERY');
    expect(names).toContain('CODEBUDDY_SPEECH_STT_BIN');
    expect(names).toContain('CODEBUDDY_LISA_SELFIE_COOLDOWN_MS');
    expect(names).toContain('CODEBUDDY_SENSORY_REGREET_MIN_MS');
    expect(getEnvDef('CODEBUDDY_LLM_EXTRA_HEADERS')?.sensitive).toBe(true);
    // Match the runtime cooldown, so config discovery does not lengthen it.
    expect(getEnvDef('CODEBUDDY_LISA_SELFIE_COOLDOWN_MS')?.default).toBe('45000');
  });

  it('should have no duplicate names', () => {
    const names = ENV_SCHEMA.map(d => d.name);
    const unique = new Set(names);
    expect(names.length).toBe(unique.size);
  });

  it('should have valid types for every entry', () => {
    for (const def of ENV_SCHEMA) {
      expect(['string', 'number', 'boolean']).toContain(def.type);
    }
  });

  it('should have a description for every entry', () => {
    for (const def of ENV_SCHEMA) {
      expect(def.description.length).toBeGreaterThan(0);
    }
  });

  it('should have a category for every entry', () => {
    const validCategories = [
      'core', 'provider', 'server', 'security', 'debug',
      'voice', 'search', 'cache', 'metrics', 'display',
    ];
    for (const def of ENV_SCHEMA) {
      expect(validCategories).toContain(def.category);
    }
  });

  it('should mark API keys as sensitive', () => {
    const apiKeyVars = ENV_SCHEMA.filter(d => d.name.endsWith('_API_KEY') || d.name.endsWith('_KEY'));
    for (const def of apiKeyVars) {
      // Only actual key variables, not paths
      if (def.type === 'string' && !def.name.includes('PATH')) {
        expect(def.sensitive).toBe(true);
      }
    }
  });

  it('should expose GROK_API_KEY as an optional provider credential', () => {
    const grokKey = ENV_SCHEMA.find(d => d.name === 'GROK_API_KEY');
    expect(grokKey?.required).toBeUndefined();
  });
});

describe('getEnvDef', () => {
  it('should return definition for known variable', () => {
    const def = getEnvDef('GROK_API_KEY');
    expect(def).toBeDefined();
    expect(def!.name).toBe('GROK_API_KEY');
    expect(def!.sensitive).toBe(true);
  });

  it('should return undefined for unknown variable', () => {
    expect(getEnvDef('TOTALLY_FAKE_VAR')).toBeUndefined();
  });

  it('defaults ChatGPT OAuth to GPT-6 Sol', () => {
    expect(getEnvDef('CHATGPT_MODEL')).toMatchObject({
      type: 'string',
      default: 'gpt-6-sol',
    });
  });

  it('keeps lm-resizer opt-in outside Cowork and documents its overrides', () => {
    expect(getEnvDef('CODEBUDDY_LM_RESIZER')).toMatchObject({
      type: 'boolean',
      default: 'false',
    });
    expect(getEnvDef('CODEBUDDY_LM_RESIZER_BIN')?.type).toBe('string');
    expect(getEnvDef('CODEBUDDY_LM_RESIZER_STORE')?.type).toBe('string');
    expect(getEnvDef('CODEBUDDY_LM_RESIZER_URL')?.default).toBe('http://127.0.0.1:8787');
    expect(getEnvDef('CODEBUDDY_LM_RESIZER_TOKEN_FILE')?.type).toBe('string');
    expect(getEnvDef('CODEBUDDY_LM_RESIZER_SERVER_TOKEN')).toMatchObject({
      type: 'string',
      sensitive: true,
    });
  });
});

describe('validateEnv', () => {
  it('should report error when required variables are missing', () => {
    const env: Record<string, string | undefined> = {};
    const result = validateEnv(env);
    expect(result.valid).toBe(false);
    expect(result.errors.length).toBeGreaterThan(0);
    expect(result.errors.some(e => e.includes('GROK_API_KEY'))).toBe(true);
  });

  it('should pass when required variables are set', () => {
    const env: Record<string, string | undefined> = {
      GROK_API_KEY: 'xai-test-key-12345',
    };
    const result = validateEnv(env);
    expect(result.valid).toBe(true);
    expect(result.errors).toHaveLength(0);
  });

  it('should accept any active provider authentication without requiring Grok', () => {
    const openAiResult = validateEnv({ OPENAI_API_KEY: 'openai-test-key' });
    expect(openAiResult.valid).toBe(true);
    expect(openAiResult.errors).toHaveLength(0);

    const chatGptResult = validateEnv({ CODEBUDDY_CHATGPT_OAUTH: 'connected' });
    expect(chatGptResult.valid).toBe(true);
    expect(chatGptResult.errors).toHaveLength(0);
  });

  it('should warn on invalid number type', () => {
    const env: Record<string, string | undefined> = {
      GROK_API_KEY: 'xai-test',
      MAX_COST: 'not-a-number',
    };
    const result = validateEnv(env);
    expect(result.warnings.some(w => w.includes('MAX_COST') && w.includes('number'))).toBe(true);
  });

  it('should warn on number below minimum', () => {
    const env: Record<string, string | undefined> = {
      GROK_API_KEY: 'xai-test',
      PORT: '0',
    };
    const result = validateEnv(env);
    expect(result.warnings.some(w => w.includes('PORT') && w.includes('minimum'))).toBe(true);
  });

  it('should warn on number above maximum', () => {
    const env: Record<string, string | undefined> = {
      GROK_API_KEY: 'xai-test',
      PORT: '99999',
    };
    const result = validateEnv(env);
    expect(result.warnings.some(w => w.includes('PORT') && w.includes('maximum'))).toBe(true);
  });

  it('should warn on invalid boolean value', () => {
    const env: Record<string, string | undefined> = {
      GROK_API_KEY: 'xai-test',
      YOLO_MODE: 'yes-please',
    };
    const result = validateEnv(env);
    expect(result.warnings.some(w => w.includes('YOLO_MODE') && w.includes('boolean'))).toBe(true);
  });

  it('should accept valid boolean values', () => {
    const env: Record<string, string | undefined> = {
      GROK_API_KEY: 'xai-test',
      YOLO_MODE: 'true',
      DEBUG: 'true',
    };
    const result = validateEnv(env);
    expect(result.warnings.filter(w => w.includes('YOLO_MODE'))).toHaveLength(0);
  });

  it('should warn on string pattern mismatch', () => {
    const env: Record<string, string | undefined> = {
      GROK_API_KEY: 'xai-test',
      SECURITY_MODE: 'ultra-secure',
    };
    const result = validateEnv(env);
    expect(result.warnings.some(w => w.includes('SECURITY_MODE') && w.includes('pattern'))).toBe(true);
  });

  it('should pass valid pattern matches', () => {
    const env: Record<string, string | undefined> = {
      GROK_API_KEY: 'xai-test',
      SECURITY_MODE: 'auto-edit',
      LOG_LEVEL: 'debug',
    };
    const result = validateEnv(env);
    expect(result.warnings.filter(w => w.includes('SECURITY_MODE'))).toHaveLength(0);
    expect(result.warnings.filter(w => w.includes('LOG_LEVEL'))).toHaveLength(0);
  });

  it('should skip validation for unset optional variables', () => {
    const env: Record<string, string | undefined> = {
      GROK_API_KEY: 'xai-test',
    };
    const result = validateEnv(env);
    expect(result.valid).toBe(true);
    // Should not have warnings about unset optional vars
    expect(result.warnings.filter(w => w.includes('MORPH_API_KEY'))).toHaveLength(0);
  });

  it('should handle empty string as unset for required vars', () => {
    const env: Record<string, string | undefined> = {
      GROK_API_KEY: '',
    };
    const result = validateEnv(env);
    expect(result.valid).toBe(false);
    expect(result.errors.some(e => e.includes('GROK_API_KEY'))).toBe(true);
  });
});

describe('maskValue', () => {
  it('should mask short values completely', () => {
    expect(maskValue('abc')).toBe('****');
    expect(maskValue('12345678')).toBe('****');
  });

  it('should show first and last 4 chars of longer values', () => {
    const masked = maskValue('xai-abcdef1234567890');
    expect(masked).toBe('xai-****7890');
    expect(masked).not.toContain('abcdef');
  });

  it('should handle exactly 9-char values', () => {
    const masked = maskValue('123456789');
    expect(masked).toBe('1234****6789');
  });
});

describe('getEnvSummary', () => {
  it('should return a formatted string with header', () => {
    const summary = getEnvSummary({});
    expect(summary).toContain('Code Buddy Environment Configuration');
    expect(summary).toContain('='.repeat(50));
  });

  it('should include category sections', () => {
    const summary = getEnvSummary({});
    expect(summary).toContain('[Core]');
    expect(summary).toContain('[Provider API Keys]');
    expect(summary).toContain('[Server]');
    expect(summary).toContain('[Security]');
    expect(summary).toContain('[Debug & Logging]');
  });

  it('should show defaults for unset variables', () => {
    const summary = getEnvSummary({});
    expect(summary).toContain('(default:');
  });

  it('should show (not set) for optional vars without defaults', () => {
    const summary = getEnvSummary({});
    expect(summary).toContain('(not set)');
  });

  it('should mask sensitive values that are set', () => {
    const summary = getEnvSummary({
      GROK_API_KEY: 'xai-super-secret-key-1234',
    });
    expect(summary).not.toContain('xai-super-secret-key-1234');
    expect(summary).toContain('xai-****1234');
  });

  it('should show non-sensitive values in clear text', () => {
    const summary = getEnvSummary({
      GROK_API_KEY: 'xai-test',
      GROK_MODEL: 'grok-3-latest',
    });
    expect(summary).toContain('grok-3-latest');
  });

  it('should mark set variables with *', () => {
    const summary = getEnvSummary({
      GROK_API_KEY: 'xai-test',
      GROK_MODEL: 'grok-3-latest',
    });
    // Set vars get * prefix
    expect(summary).toContain('* GROK_MODEL=grok-3-latest');
  });

  it('should show set count in footer', () => {
    const summary = getEnvSummary({
      GROK_API_KEY: 'xai-test',
      GROK_MODEL: 'grok-3',
    });
    expect(summary).toContain(`2/${ENV_SCHEMA.length} variables set`);
  });

  it('should include validation errors in output', () => {
    const summary = getEnvSummary({});
    expect(summary).toContain('Errors:');
    expect(summary).toContain('GROK_API_KEY');
  });

  it('should include validation warnings in output', () => {
    const summary = getEnvSummary({
      GROK_API_KEY: 'xai-test',
      MAX_COST: 'abc',
    });
    expect(summary).toContain('Warnings:');
    expect(summary).toContain('MAX_COST');
  });

  it('should include legend', () => {
    const summary = getEnvSummary({});
    expect(summary).toContain('Legend:');
    expect(summary).toContain('at least one provider authentication');
  });

  it('should not mark Grok as the sole required variable', () => {
    const summary = getEnvSummary({});
    const lines = summary.split('\n');
    const apiKeyLine = lines.find(l => l.includes('GROK_API_KEY') && !l.includes('Errors'));
    expect(apiKeyLine).toBeDefined();
    expect(apiKeyLine).not.toContain('[required]');
  });
});

describe('schema defaults', () => {
  it('should have sensible defaults for core variables', () => {
    const model = getEnvDef('GROK_MODEL');
    expect(model?.default).toBeDefined();

    const yolo = getEnvDef('YOLO_MODE');
    expect(yolo?.default).toBe('false');

    const maxCost = getEnvDef('MAX_COST');
    expect(maxCost?.default).toBe('10');
  });

  it('should have sensible defaults for server variables', () => {
    const port = getEnvDef('PORT');
    expect(port?.default).toBe('3000');
    expect(port?.type).toBe('number');
    expect(port?.min).toBe(1);
    expect(port?.max).toBe(65535);

    const host = getEnvDef('HOST');
    expect(host?.default).toBe('127.0.0.1');
  });

  it('should have correct type for boolean env vars', () => {
    const boolVars = ['YOLO_MODE', 'GROK_FORCE_TOOLS', 'CACHE_TRACE', 'PERF_TIMING', 'NO_COLOR'];
    for (const name of boolVars) {
      const def = getEnvDef(name);
      expect(def?.type).toBe('boolean');
    }
  });

  it('should have correct type for number env vars', () => {
    const numVars = ['MAX_COST', 'PORT', 'RATE_LIMIT_MAX', 'RATE_LIMIT_WINDOW', 'METRICS_INTERVAL'];
    for (const name of numVars) {
      const def = getEnvDef(name);
      expect(def?.type).toBe('number');
    }
  });
});
