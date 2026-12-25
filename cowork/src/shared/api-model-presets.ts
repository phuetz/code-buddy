import { ANTHROPIC_DEFAULT_MODEL } from './anthropic-models';
import { customEndpointChoices, defaultModelOf, exampleModels, modelChoices, registryPicks } from './model-data';
export type SharedProviderType =
  | 'chatgpt'
  | 'openrouter'
  | 'anthropic'
  | 'custom'
  | 'openai'
  | 'gemini'
  | 'ollama'
  | 'lmstudio'
  | 'grok'
  | 'groq'
  | 'together'
  | 'fireworks'
  | 'vllm'
  | 'mistral';

export type SharedCustomProtocolType = 'anthropic' | 'openai' | 'gemini';

export interface SharedProviderPreset {
  name: string;
  baseUrl: string;
  models: Array<{ id: string; name: string }>;
  keyPlaceholder: string;
  keyHint: string;
}

export interface SharedProviderPresets {
  chatgpt: SharedProviderPreset;
  openrouter: SharedProviderPreset;
  anthropic: SharedProviderPreset;
  custom: SharedProviderPreset;
  openai: SharedProviderPreset;
  gemini: SharedProviderPreset;
  ollama: SharedProviderPreset;
  lmstudio: SharedProviderPreset;
  grok: SharedProviderPreset;
  groq: SharedProviderPreset;
  together: SharedProviderPreset;
  fireworks: SharedProviderPreset;
  vllm: SharedProviderPreset;
  mistral: SharedProviderPreset;
}

export interface ModelInputGuidance {
  placeholder: string;
  hint: string;
}

export const API_PROVIDER_PRESETS: SharedProviderPresets = {
  chatgpt: {
    name: 'ChatGPT',
    // Routed by CodeBuddyClient → ChatGptResponsesProvider when this
    // baseURL substring is detected. The OAuth token replaces the
    // API key (sentinel `oauth-chatgpt`).
    baseUrl: 'https://chatgpt.com/backend-api/codex',
    models: modelChoices('chatgpt'),
    keyPlaceholder: 'oauth-chatgpt',
    keyHint: 'OAuth sign-in; no API key is required.',
  },
  openrouter: {
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    models: modelChoices('openrouter'),
    keyPlaceholder: 'sk-or-v1-...',
    keyHint: 'Get it from openrouter.ai/keys.',
  },
  anthropic: {
    name: 'Anthropic',
    baseUrl: 'https://api.anthropic.com',
    models: modelChoices('anthropic'),
    keyPlaceholder: 'sk-ant-...',
    keyHint: 'Get it from console.anthropic.com.',
  },
  openai: {
    name: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    models: modelChoices('openai'),
    keyPlaceholder: 'sk-...',
    keyHint: 'Get it from platform.openai.com.',
  },
  gemini: {
    name: 'Gemini',
    baseUrl: 'https://generativelanguage.googleapis.com',
    models: modelChoices('gemini'),
    keyPlaceholder: 'AIza...',
    keyHint: 'Get it from aistudio.google.com.',
  },
  ollama: {
    name: 'Ollama',
    baseUrl: 'http://localhost:11434/v1',
    models: modelChoices('ollama'),
    keyPlaceholder: 'Optional',
    keyHint: 'Most Ollama servers can leave this empty. Add a key only if your proxy requires one.',
  },
  lmstudio: {
    name: 'LM Studio',
    baseUrl: 'http://localhost:1234/v1',
    models: modelChoices('lmstudio'),
    keyPlaceholder: 'Optional',
    keyHint: 'LM Studio local servers usually do not need a key. Add one only if your proxy requires one.',
  },
  custom: {
    name: 'Custom endpoint',
    baseUrl: '',
    models: customEndpointChoices(),
    keyPlaceholder: 'sk-xxx',
    keyHint: 'Enter the API key for this endpoint.',
  },
  grok: {
    name: 'Grok (xAI)',
    baseUrl: 'https://api.x.ai/v1',
    models: modelChoices('grok'),
    keyPlaceholder: 'xai-...',
    keyHint: 'Get it from console.x.ai.',
  },
  groq: {
    name: 'Groq',
    baseUrl: 'https://api.groq.com/openai/v1',
    models: modelChoices('groq'),
    keyPlaceholder: 'gsk_...',
    keyHint: 'Get it from console.groq.com/keys.',
  },
  together: {
    name: 'Together AI',
    baseUrl: 'https://api.together.xyz/v1',
    models: modelChoices('together'),
    keyPlaceholder: '...',
    keyHint: 'Get it from api.together.xyz/settings/api-keys.',
  },
  fireworks: {
    name: 'Fireworks AI',
    baseUrl: 'https://api.fireworks.ai/inference/v1',
    models: modelChoices('fireworks'),
    keyPlaceholder: 'fw_...',
    keyHint: 'Get it from fireworks.ai/account/api-keys.',
  },
  vllm: {
    name: 'vLLM (self-hosted)',
    baseUrl: 'http://localhost:8000/v1',
    models: modelChoices('vllm'),
    keyPlaceholder: 'Optional',
    keyHint: 'Self-hosted vLLM usually needs no key. Set the model id to the one your server serves.',
  },
  mistral: {
    name: 'Mistral',
    baseUrl: 'https://api.mistral.ai/v1',
    models: modelChoices('mistral'),
    keyPlaceholder: '...',
    keyHint: 'Get it from console.mistral.ai.',
  },
};

export const PI_AI_CURATED_PRESETS: Record<string, { piProvider: string; pick: string[] }> = {
  openrouter: { piProvider: 'openrouter', pick: registryPicks('openrouter') },
  anthropic: { piProvider: 'anthropic', pick: registryPicks('anthropic') },
  openai: { piProvider: 'openai', pick: registryPicks('openai') },
  gemini: { piProvider: 'google', pick: registryPicks('gemini') },
};

export function getModelInputGuidance(
  provider: SharedProviderType,
  customProtocol: SharedCustomProtocolType = 'anthropic'
): ModelInputGuidance {
  if (provider === 'openrouter') {
    return {
      placeholder: registryPicks('openrouter').slice(0, 3).join(', '),
      hint: 'Use the exact model ID for the selected protocol or endpoint.',
    };
  }

  if (provider === 'custom' && customProtocol === 'openai') {
    return {
      placeholder: `${exampleModels('deepseek', 2)}, ${defaultModelOf('alibaba')}`,
      hint: 'Use the exact model ID for the selected protocol or endpoint.',
    };
  }

  if (provider === 'custom' && customProtocol === 'gemini') {
    return {
      placeholder: exampleModels('gemini'),
      hint: 'Use the exact model ID for the selected protocol or endpoint.',
    };
  }

  if (provider === 'custom') {
    return {
      placeholder: `${defaultModelOf('zai')}, ${defaultModelOf('kimi-coding')}, ${ANTHROPIC_DEFAULT_MODEL}`,
      hint: 'Use the exact model ID for the selected protocol or endpoint.',
    };
  }

  if (provider === 'openai') {
    return {
      placeholder: exampleModels('openai'),
      hint: 'Use the exact model ID for the selected protocol or endpoint.',
    };
  }

  if (provider === 'ollama') {
    return {
      placeholder: exampleModels('ollama'),
      hint: 'Use the exact model ID returned by your Ollama server.',
    };
  }

  if (provider === 'lmstudio') {
    return {
      placeholder: exampleModels('lmstudio'),
      hint: 'Use the exact model ID returned by your LM Studio server.',
    };
  }

  const compatPlaceholder = provider === 'vllm'
    ? 'model (your served model id)'
    : provider === 'grok' || provider === 'groq' || provider === 'together'
        || provider === 'fireworks' || provider === 'mistral'
      ? exampleModels(provider)
      : undefined;
  if (compatPlaceholder) {
    return {
      placeholder: compatPlaceholder,
      hint: 'Use the exact model ID served by this endpoint.',
    };
  }

  if (provider === 'gemini') {
    return {
      placeholder: exampleModels('gemini'),
      hint: 'Use the exact model ID for the selected protocol or endpoint.',
    };
  }

  return {
    placeholder: exampleModels('anthropic', 2),
    hint: 'Use the exact model ID for the selected protocol or endpoint.',
  };
}
