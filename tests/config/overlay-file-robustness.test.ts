import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  loadBlenderFramingConfig,
  parseBlenderFramingConfig,
} from '../../src/config/blender-framing-config.js';
import {
  loadChatGptSubscriptionData,
  parseChatGptSubscriptionData,
} from '../../src/config/chatgpt-subscription-data.js';
import { loadClientRuntime, parseClientRuntime } from '../../src/config/client-runtime.js';
import {
  loadInputEffectConfig,
  parseInputEffectConfig,
} from '../../src/config/input-effect-config.js';
import { loadLocalModelCatalogue } from '../../src/config/local-model-policy.js';
import {
  loadModelCapabilityData,
  parseModelCapabilityEntries,
} from '../../src/config/model-capability-data.js';
import { loadFallbackData } from '../../src/config/model-fallback-data.js';
import { loadProviderModelData } from '../../src/config/provider-model-data.js';
import {
  loadSessionCommandsConfig,
  parseSessionCommandsConfig,
  resetSessionCommandsWarningForTests,
} from '../../src/config/session-commands.js';
import { loadTelegramWidgetsConfig } from '../../src/config/telegram-widgets.js';
import { loadVoiceEdgeSettings } from '../../src/config/voice-edges-data.js';
import {
  loadXaiSubscriptionData,
  parseXaiSubscriptionData,
} from '../../src/config/xai-subscription-data.js';
import blenderDefaults from '../../src/config/defaults/blender-framing.json' with { type: 'json' };
import inputEffectDefaults from '../../src/config/defaults/input-effect-detector.json' with { type: 'json' };
import chatGptDefaults from '../../src/config/data/chatgpt-subscription.json' with { type: 'json' };
import localModelDefaults from '../../src/config/data/local-model-policy.json' with { type: 'json' };
import capabilityDefaults from '../../src/config/data/model-capabilities.json' with { type: 'json' };
import providerDefaults from '../../src/config/data/provider-models.json' with { type: 'json' };
import telegramDefaults from '../../src/config/data/telegram-widgets.json' with { type: 'json' };
import voiceDefaults from '../../src/config/data/voice-edges.json' with { type: 'json' };
import xaiDefaults from '../../src/config/data/xai-subscription.json' with { type: 'json' };
import { logger } from '../../src/utils/logger.js';
import { testConfigFileCases } from '../helpers/config-file-cases.js';
import { makeTmpDir, removeTestDir } from '../helpers/tmp.js';

const json = (value: unknown): string => JSON.stringify(value);
const envAt = (home: string): NodeJS.ProcessEnv => ({ CODEBUDDY_HOME: home, HOME: home });
const fileAt = (home: string, ...segments: string[]): string => path.join(home, ...segments);

const chatGptLoaded = {
  include: { exact: ['qa-model'], prefixes: ['qa-'], contains: ['-qa'] },
  exclude: { exact: [], prefixes: [], contains: ['/'] },
};
testConfigFileCases({
  name: 'ChatGPT subscription overlay',
  fixture: (home) => ({
    file: fileAt(home, '.codebuddy', 'models', 'chatgpt-subscription.json'),
    read: () => loadChatGptSubscriptionData(envAt(home)),
  }),
  validText: json(chatGptLoaded),
  truncatedText: '{"include":',
  fallback: parseChatGptSubscriptionData(chatGptDefaults),
  loaded: chatGptLoaded,
});

const clientOverlay = { endpoints: { lmStudio: 'http://127.0.0.1:29999' } };
testConfigFileCases({
  name: 'client runtime overlay',
  fixture: (home) => ({
    file: fileAt(home, '.codebuddy', 'models', 'client-runtime.json'),
    read: () => loadClientRuntime(envAt(home)),
  }),
  validText: json(clientOverlay),
  truncatedText: '{"endpoints":',
  fallback: parseClientRuntime({}),
  loaded: parseClientRuntime(clientOverlay),
});

const inputEffectLoaded = parseInputEffectConfig({
  ...inputEffectDefaults,
  consecutiveThreshold: 7,
});
testConfigFileCases({
  name: 'input-effect overlay',
  fixture: (home) => ({
    file: fileAt(home, '.codebuddy', 'config', 'input-effect-detector.json'),
    read: () => loadInputEffectConfig(envAt(home)),
  }),
  validText: json(inputEffectLoaded),
  truncatedText: '{"consecutiveThreshold":',
  fallback: parseInputEffectConfig(inputEffectDefaults),
  loaded: inputEffectLoaded,
});

const blenderLoaded = parseBlenderFramingConfig({ ...blenderDefaults, cameraMargin: 1.25 });
testConfigFileCases({
  name: 'Blender framing overlay',
  fixture: (home) => ({
    file: fileAt(home, '.codebuddy', 'config', 'blender-framing.json'),
    read: () => loadBlenderFramingConfig(envAt(home)),
  }),
  validText: json(blenderLoaded),
  truncatedText: '{"cameraMargin":',
  fallback: parseBlenderFramingConfig(blenderDefaults),
  loaded: blenderLoaded,
});

const localModelOverlay = { recommendedMinParamsB: 2, recommendedMaxParamsB: 20 };
testConfigFileCases({
  name: 'local model policy overlay',
  fixture: (home) => ({
    file: fileAt(home, '.codebuddy', 'models', 'local-model-policy.json'),
    read: () => loadLocalModelCatalogue(envAt(home)),
  }),
  validText: json(localModelOverlay),
  truncatedText: '{"recommendedMinParamsB":',
  fallback: localModelDefaults,
  loaded: { ...localModelDefaults, ...localModelOverlay },
});

const capabilityOverlay = [{ model: 'qa-model', supportsToolCalls: false }];
const capabilityFallback = parseModelCapabilityEntries(capabilityDefaults, 'test defaults');
testConfigFileCases({
  name: 'model capability overlay',
  fixture: (home) => ({
    file: fileAt(home, '.codebuddy', 'models', 'model-capabilities.json'),
    read: () => loadModelCapabilityData(envAt(home)),
  }),
  validText: json(capabilityOverlay),
  truncatedText: '[{"model":',
  fallback: capabilityFallback,
  loaded: [...capabilityOverlay, ...capabilityFallback],
});

// Shipped data without any user file: provider defaults come from provider-models.json.
const fallbackDefaults = loadFallbackData(envAt('/aucun-profil'));
const fallbackOverlay = { defaults: { xai: 'qa-model' } };
testConfigFileCases({
  name: 'model fallback overlay',
  fixture: (home) => ({
    file: fileAt(home, '.codebuddy', 'models', 'fallbacks.json'),
    read: () => loadFallbackData(envAt(home)),
  }),
  validText: json(fallbackOverlay),
  truncatedText: '{"defaults":',
  fallback: fallbackDefaults,
  loaded: {
    ...fallbackDefaults,
    defaults: { ...fallbackDefaults.defaults, ...fallbackOverlay.defaults },
  },
});

const providerOverlay = { ollama: { defaultModel: 'qa-model' } };
testConfigFileCases({
  name: 'provider model overlay',
  fixture: (home) => ({
    file: fileAt(home, '.codebuddy', 'models', 'provider-models.json'),
    read: () => loadProviderModelData(envAt(home)),
  }),
  validText: json(providerOverlay),
  truncatedText: '{"ollama":',
  fallback: providerDefaults,
  loaded: {
    ...providerDefaults,
    ollama: { ...providerDefaults.ollama, ...providerOverlay.ollama },
  },
});

const sessionOverlay = { resume: { pickerLimit: 7 } };
testConfigFileCases({
  name: 'session commands overlay',
  fixture: (home) => ({
    file: fileAt(home, '.codebuddy', 'session-commands.json'),
    read: () => {
      resetSessionCommandsWarningForTests();
      return loadSessionCommandsConfig(envAt(home));
    },
  }),
  validText: json(sessionOverlay),
  truncatedText: '{"resume":',
  fallback: parseSessionCommandsConfig({}),
  loaded: parseSessionCommandsConfig(sessionOverlay),
});

const telegramOverlay = { queryBytes: 32 };
testConfigFileCases({
  name: 'Telegram widgets overlay',
  fixture: (home) => {
    const file = fileAt(home, '.codebuddy', 'telegram-widgets.json');
    vi.stubEnv('CODEBUDDY_TELEGRAM_WIDGETS_CONFIG', file);
    return { file, read: () => loadTelegramWidgetsConfig() };
  },
  validText: json(telegramOverlay),
  truncatedText: '{"queryBytes":',
  fallback: telegramDefaults,
  loaded: { ...telegramDefaults, ...telegramOverlay },
});

const voiceOverlay = { tail: { marginMs: 42 } };
testConfigFileCases({
  name: 'voice edges overlay',
  fixture: (home) => ({
    file: fileAt(home, '.codebuddy', 'voice-edges.json'),
    read: () => loadVoiceEdgeSettings(envAt(home)),
  }),
  validText: json(voiceOverlay),
  truncatedText: '{"tail":',
  fallback: voiceDefaults,
  loaded: { ...voiceDefaults, tail: { ...voiceDefaults.tail, ...voiceOverlay.tail } },
});

const xaiLoaded = { baseUrl: 'https://qa.example.test/v1' };
testConfigFileCases({
  name: 'xAI subscription overlay',
  fixture: (home) => ({
    file: fileAt(home, '.codebuddy', 'models', 'xai-subscription.json'),
    read: () => loadXaiSubscriptionData(envAt(home)),
  }),
  validText: json(xaiLoaded),
  truncatedText: '{"baseUrl":',
  fallback: parseXaiSubscriptionData(xaiDefaults),
  loaded: xaiLoaded,
});

describe('optional overlays', () => {
  let root: string | undefined;

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (process.env.CODEBUDDY_KEEP_QA_ARTIFACTS !== 'true') removeTestDir(root);
  });

  const readers: [string, (home: string) => unknown][] = [
    ['ChatGPT subscription', (home) => loadChatGptSubscriptionData(envAt(home))],
    ['client runtime', (home) => loadClientRuntime(envAt(home))],
    ['input-effect', (home) => loadInputEffectConfig(envAt(home))],
    ['Blender framing', (home) => loadBlenderFramingConfig(envAt(home))],
    ['local model policy', (home) => loadLocalModelCatalogue(envAt(home))],
    ['model capabilities', (home) => loadModelCapabilityData(envAt(home))],
    ['model fallbacks', (home) => loadFallbackData(envAt(home))],
    ['provider models', (home) => loadProviderModelData(envAt(home))],
    [
      'session commands',
      (home) => {
        resetSessionCommandsWarningForTests();
        return loadSessionCommandsConfig(envAt(home));
      },
    ],
    [
      'Telegram widgets',
      (home) => {
        vi.stubEnv(
          'CODEBUDDY_TELEGRAM_WIDGETS_CONFIG',
          fileAt(home, '.codebuddy', 'telegram-widgets.json')
        );
        return loadTelegramWidgetsConfig();
      },
    ],
    ['voice edges', (home) => loadVoiceEdgeSettings(envAt(home))],
    ['xAI subscription', (home) => loadXaiSubscriptionData(envAt(home))],
  ];

  it.each(readers)('%s keeps a missing optional file silent', (_name, read) => {
    root = makeTmpDir('config-file-missing-');
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    expect(() => read(path.join(root!, 'réglages absents'))).not.toThrow();
    expect(warn).not.toHaveBeenCalled();
  });
});
