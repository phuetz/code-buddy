import { DEFAULT_BASE_URL, isSameDestination, normalizeLocalV1BaseURL } from '../utils/base-url.js';
import { getStartupProviderModels } from '../config/provider-model-data.js';
import { getOllamaV1BaseUrl } from '../utils/ollama-url.js';
/**
 * Runtime provider catalog.
 *
 * Hermes resolves providers as runtime data (`provider`, `api_mode`,
 * `base_url`, `api_key`, `source`) before the agent loop starts. Code Buddy's
 * main runtime still consumes the simpler `(apiKey, model, baseURL)` tuple, so
 * this catalog is the shared bridge between provider UX and that client.
 */

export type ProviderApiMode =
  | 'openai-compatible'
  | 'gemini-native'
  | 'chatgpt-responses'
  | 'azure-openai'
  | 'aws-bedrock'
  | 'copilot-chat';

export type ProviderAuthMode =
  | 'api-key'
  | 'oauth'
  | 'local'
  | 'none';

export type RuntimeProviderId =
  | 'chatgpt'
  | 'agy-cli'
  | 'claude-cli'
  | 'ollama'
  | 'lemonade'
  | 'ollama-cloud'
  | 'lmstudio'
  | 'grok'
  | 'gemini'
  | 'openai'
  | 'anthropic'
  | 'mistral'
  | 'groq'
  | 'together'
  | 'fireworks'
  | 'openrouter'
  | 'novita'
  | 'zai'
  | 'kimi-coding'
  | 'kimi-coding-cn'
  | 'arcee'
  | 'gmi'
  | 'minimax'
  | 'minimax-cn'
  | 'alibaba'
  | 'alibaba-coding-plan'
  | 'kilocode'
  | 'xiaomi'
  | 'tencent-tokenhub'
  | 'opencode-zen'
  | 'opencode-go'
  | 'deepseek'
  | 'huggingface'
  | 'nvidia'
  | 'omniroute'
  | 'ai21'
  | 'ant-ling'
  | 'cerebras'
  | 'cohere'
  | 'deepinfra'
  | 'featherless-ai'
  | 'friendliai'
  | 'hyperbolic'
  | 'inception'
  | 'inference-net'
  | 'internlm'
  | 'liquid'
  | 'longcat'
  | 'modelscope'
  | 'nscale'
  | 'openadapter'
  | 'pioneer'
  | 'reka'
  | 'sambanova'
  | 'sarvam'
  | 'scaleway'
  | 'tokenrouter'
  | 'typhoon'
  | 'zenmux'
  | 'stepfun'
  | 'vllm'
  | 'custom'
  | 'azure'
  | 'bedrock'
  | 'copilot';

export type ProviderRuntimeSupport = 'direct' | 'plugin-native';

export interface RuntimeProviderCatalogEntry {
  id: RuntimeProviderId;
  aliases?: string[];
  label: string;
  freeTier?: string;
  authMode: ProviderAuthMode;
  apiMode: ProviderApiMode;
  runtimeSupport: ProviderRuntimeSupport;
  priority: number;
  apiKeyEnvKeys: string[];
  baseUrlEnvKeys: string[];
  modelEnvKeys: string[];
  defaultBaseURL: string;
  defaultModel: string;
  apiKeyPlaceholder?: string;
  models: string[];
  notes?: string;
}

export interface ResolvedRuntimeProvider {
  provider: RuntimeProviderId;
  label: string;
  apiMode: ProviderApiMode;
  authMode: ProviderAuthMode;
  apiKey: string;
  baseURL: string;
  defaultModel: string;
  source: 'oauth' | 'environment' | 'override';
}

export interface ResolvedPluginRuntimeProvider {
  provider: RuntimeProviderId;
  label: string;
  apiMode: ProviderApiMode;
  authMode: ProviderAuthMode;
  runtimeSupport: 'plugin-native';
  pluginId: string;
  configured: boolean;
  credentialSources: string[];
  baseURL?: string;
  defaultModel: string;
  notes?: string;
}

type EnvLike = Record<string, string | undefined>;

export interface ProviderCatalogResolveOptions {
  env?: EnvLike;
  providerOverride?: string | null;
  hasChatGptOAuth?: boolean;
  requireConfigured?: boolean;
}

const providerModels = getStartupProviderModels();

export const RUNTIME_PROVIDER_CATALOG: RuntimeProviderCatalogEntry[] = [
  {
    id: 'chatgpt',
    aliases: ['codex', 'openai-codex', 'chatgpt-oauth'],
    label: 'ChatGPT (OAuth)',
    authMode: 'oauth',
    apiMode: 'chatgpt-responses',
    runtimeSupport: 'direct',
    priority: 10,
    apiKeyEnvKeys: ['CODEBUDDY_CHATGPT_OAUTH'],
    baseUrlEnvKeys: [],
    modelEnvKeys: ['CHATGPT_MODEL'],
    defaultBaseURL: 'https://chatgpt.com/backend-api/codex',
    defaultModel: providerModels['chatgpt'].defaultModel,
    apiKeyPlaceholder: 'oauth-chatgpt',
    models: providerModels['chatgpt'].models,
  },
  {
    id: 'claude-cli',
    aliases: ['claude-code'],
    label: 'Claude Code CLI (subscription)',
    authMode: 'oauth',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 12,
    apiKeyEnvKeys: [],
    baseUrlEnvKeys: [],
    modelEnvKeys: ['CODEBUDDY_CLAUDE_CLI_MODEL'],
    defaultBaseURL: 'claude-cli://local',
    defaultModel: 'claude-cli/default',
    apiKeyPlaceholder: 'claude-cli',
    models: ['claude-cli/default'],
    notes: 'Explicit opt-in; authentication and default model managed by Claude Code. Conversation only, no tools; cloud inference.',
  },
  {
    id: 'agy-cli',
    aliases: ['agy', 'antigravity'],
    label: 'Google Antigravity (subscription)',
    authMode: 'none',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 11,
    apiKeyEnvKeys: [],
    baseUrlEnvKeys: [],
    modelEnvKeys: ['AGY_MODEL'],
    defaultBaseURL: 'agy-cli://local',
    defaultModel: providerModels['agy-cli'].defaultModel,
    apiKeyPlaceholder: 'agy-cli',
    models: providerModels['agy-cli'].models,
    notes: 'Subscription CLI bridge; availability and model names are discovered from `agy models`.',
  },
  {
    id: 'ollama',
    label: 'Ollama',
    freeTier: 'local, $0',
    authMode: 'local',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 20,
    apiKeyEnvKeys: ['OLLAMA_API_KEY'],
    baseUrlEnvKeys: ['OLLAMA_HOST', 'OLLAMA_BASE_URL'],
    modelEnvKeys: ['OLLAMA_MODEL', 'GROK_MODEL'],
    defaultBaseURL: getOllamaV1BaseUrl({}),
    defaultModel: providerModels['ollama'].defaultModel,
    apiKeyPlaceholder: 'ollama',
    models: providerModels['ollama'].models,
  },
  {
    id: 'lemonade',
    aliases: ['lemond'],
    label: 'Lemonade Server',
    freeTier: 'local, $0',
    authMode: 'local',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 19,
    apiKeyEnvKeys: ['LEMONADE_API_KEY'],
    baseUrlEnvKeys: ['LEMONADE_HOST'],
    modelEnvKeys: ['LEMONADE_MODEL'],
    defaultBaseURL: 'http://127.0.0.1:13305/api/v1',
    defaultModel: providerModels['lemonade'].defaultModel,
    apiKeyPlaceholder: 'lemonade',
    models: providerModels['lemonade'].models,
    notes: 'Local Ryzen AI runtime; installed models are discovered from /api/v1/models.',
  },
  {
    id: 'lmstudio',
    aliases: ['lm-studio', 'lm_studio'],
    label: 'LM Studio',
    freeTier: 'local, $0',
    authMode: 'local',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 21,
    apiKeyEnvKeys: ['LMSTUDIO_API_KEY', 'LM_STUDIO_API_KEY'],
    baseUrlEnvKeys: ['LMSTUDIO_HOST', 'LM_STUDIO_HOST', 'LMSTUDIO_BASE_URL', 'LM_STUDIO_BASE_URL'],
    modelEnvKeys: ['LMSTUDIO_MODEL', 'LM_STUDIO_MODEL'],
    defaultBaseURL: 'http://localhost:1234/v1',
    defaultModel: providerModels['lmstudio'].defaultModel,
    apiKeyPlaceholder: 'lm-studio',
    models: providerModels['lmstudio'].models,
  },
  {
    id: 'grok',
    aliases: ['xai'],
    label: 'Grok (xAI)',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 30,
    apiKeyEnvKeys: ['GROK_API_KEY', 'XAI_API_KEY'],
    baseUrlEnvKeys: ['GROK_BASE_URL', 'XAI_BASE_URL'],
    modelEnvKeys: ['GROK_MODEL', 'XAI_MODEL'],
    defaultBaseURL: 'https://api.x.ai/v1',
    defaultModel: providerModels['grok'].defaultModel,
    models: providerModels['grok'].models,
  },
  {
    id: 'gemini',
    aliases: ['google'],
    label: 'Gemini (Google)',
    authMode: 'api-key',
    apiMode: 'gemini-native',
    runtimeSupport: 'direct',
    priority: 40,
    apiKeyEnvKeys: ['GOOGLE_API_KEY', 'GEMINI_API_KEY'],
    baseUrlEnvKeys: ['GEMINI_BASE_URL', 'GOOGLE_AI_BASE_URL'],
    modelEnvKeys: ['GEMINI_MODEL', 'GOOGLE_MODEL'],
    defaultBaseURL: 'https://generativelanguage.googleapis.com/v1beta',
    defaultModel: providerModels['gemini'].defaultModel,
    models: providerModels['gemini'].models,
  },
  {
    id: 'openai',
    aliases: ['openai-api'],
    label: 'OpenAI',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 50,
    apiKeyEnvKeys: ['OPENAI_API_KEY'],
    baseUrlEnvKeys: ['OPENAI_BASE_URL'],
    modelEnvKeys: ['OPENAI_MODEL'],
    defaultBaseURL: 'https://api.openai.com/v1',
    defaultModel: providerModels['openai'].defaultModel,
    models: providerModels['openai'].models,
  },
  {
    id: 'anthropic',
    aliases: ['claude', 'claude-code'],
    label: 'Claude (Anthropic)',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 60,
    apiKeyEnvKeys: ['ANTHROPIC_API_KEY'],
    baseUrlEnvKeys: ['ANTHROPIC_BASE_URL'],
    modelEnvKeys: ['ANTHROPIC_MODEL', 'CLAUDE_MODEL'],
    defaultBaseURL: 'https://api.anthropic.com/v1',
    defaultModel: providerModels['anthropic'].defaultModel,
    models: providerModels['anthropic'].models,
  },
  {
    id: 'mistral',
    label: 'Mistral AI',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 70,
    apiKeyEnvKeys: ['MISTRAL_API_KEY'],
    baseUrlEnvKeys: ['MISTRAL_BASE_URL'],
    modelEnvKeys: ['MISTRAL_MODEL'],
    defaultBaseURL: 'https://api.mistral.ai/v1',
    defaultModel: providerModels['mistral'].defaultModel,
    models: providerModels['mistral'].models,
  },
  {
    id: 'deepseek',
    label: 'DeepSeek',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 72,
    apiKeyEnvKeys: ['DEEPSEEK_API_KEY'],
    baseUrlEnvKeys: ['DEEPSEEK_BASE_URL'],
    modelEnvKeys: ['DEEPSEEK_MODEL'],
    defaultBaseURL: 'https://api.deepseek.com/v1',
    defaultModel: providerModels['deepseek'].defaultModel,
    models: providerModels['deepseek'].models,
  },
  {
    id: 'groq',
    label: 'Groq',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 80,
    apiKeyEnvKeys: ['GROQ_API_KEY'],
    baseUrlEnvKeys: ['GROQ_BASE_URL'],
    modelEnvKeys: ['GROQ_MODEL'],
    defaultBaseURL: 'https://api.groq.com/openai/v1',
    defaultModel: providerModels['groq'].defaultModel,
    models: providerModels['groq'].models,
  },
  {
    id: 'together',
    label: 'Together AI',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 90,
    apiKeyEnvKeys: ['TOGETHER_API_KEY'],
    baseUrlEnvKeys: ['TOGETHER_BASE_URL'],
    modelEnvKeys: ['TOGETHER_MODEL'],
    defaultBaseURL: 'https://api.together.xyz/v1',
    defaultModel: providerModels['together'].defaultModel,
    models: providerModels['together'].models,
  },
  {
    id: 'fireworks',
    label: 'Fireworks AI',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 100,
    apiKeyEnvKeys: ['FIREWORKS_API_KEY'],
    baseUrlEnvKeys: ['FIREWORKS_BASE_URL'],
    modelEnvKeys: ['FIREWORKS_MODEL'],
    defaultBaseURL: 'https://api.fireworks.ai/inference/v1',
    defaultModel: providerModels['fireworks'].defaultModel,
    models: providerModels['fireworks'].models,
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 110,
    apiKeyEnvKeys: ['OPENROUTER_API_KEY'],
    baseUrlEnvKeys: ['OPENROUTER_BASE_URL'],
    modelEnvKeys: ['OPENROUTER_MODEL'],
    defaultBaseURL: 'https://openrouter.ai/api/v1',
    defaultModel: providerModels['openrouter'].defaultModel,
    // Curated zero-cost council pool. Availability of a pinned :free endpoint
    // can fluctuate, so openrouter/free stays first as the resilient default.
    models: providerModels['openrouter'].models,
  },
  {
    id: 'novita',
    aliases: ['novita-ai'],
    label: 'NovitaAI',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 111,
    apiKeyEnvKeys: ['NOVITA_API_KEY'],
    baseUrlEnvKeys: ['NOVITA_BASE_URL'],
    modelEnvKeys: ['NOVITA_MODEL'],
    defaultBaseURL: 'https://api.novita.ai/openai/v1',
    defaultModel: providerModels['novita'].defaultModel,
    models: providerModels['novita'].models,
  },
  {
    id: 'zai',
    aliases: ['glm', 'zai-coding', 'zhipu'],
    label: 'z.ai / GLM',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 112,
    apiKeyEnvKeys: ['GLM_API_KEY', 'ZAI_API_KEY'],
    baseUrlEnvKeys: ['GLM_BASE_URL', 'ZAI_BASE_URL'],
    modelEnvKeys: ['GLM_MODEL', 'ZAI_MODEL'],
    defaultBaseURL: 'https://api.z.ai/api/paas/v4',
    defaultModel: providerModels['zai'].defaultModel,
    models: providerModels['zai'].models,
  },
  {
    id: 'kimi-coding',
    aliases: ['kimi', 'moonshot', 'moonshot-ai'],
    label: 'Kimi / Moonshot',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 113,
    apiKeyEnvKeys: ['KIMI_API_KEY', 'MOONSHOT_API_KEY'],
    baseUrlEnvKeys: ['KIMI_BASE_URL', 'MOONSHOT_BASE_URL'],
    modelEnvKeys: ['KIMI_MODEL', 'MOONSHOT_MODEL'],
    defaultBaseURL: 'https://api.moonshot.ai/v1',
    defaultModel: providerModels['kimi-coding'].defaultModel,
    models: providerModels['kimi-coding'].models,
  },
  {
    id: 'kimi-coding-cn',
    aliases: ['kimi-cn', 'moonshot-cn'],
    label: 'Kimi / Moonshot China',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 114,
    apiKeyEnvKeys: ['KIMI_CN_API_KEY'],
    baseUrlEnvKeys: ['KIMI_CN_BASE_URL'],
    modelEnvKeys: ['KIMI_CN_MODEL'],
    defaultBaseURL: 'https://api.moonshot.cn/v1',
    defaultModel: providerModels['kimi-coding-cn'].defaultModel,
    models: providerModels['kimi-coding-cn'].models,
  },
  {
    id: 'arcee',
    aliases: ['arcee-ai', 'arceeai'],
    label: 'Arcee AI',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 115,
    apiKeyEnvKeys: ['ARCEEAI_API_KEY', 'ARCEE_API_KEY'],
    baseUrlEnvKeys: ['ARCEEAI_BASE_URL', 'ARCEE_BASE_URL'],
    modelEnvKeys: ['ARCEEAI_MODEL', 'ARCEE_MODEL'],
    defaultBaseURL: 'https://api.arcee.ai/api/v1',
    defaultModel: providerModels['arcee'].defaultModel,
    models: providerModels['arcee'].models,
  },
  {
    id: 'gmi',
    aliases: ['gmi-cloud', 'gmicloud'],
    label: 'GMI Cloud',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 116,
    apiKeyEnvKeys: ['GMI_API_KEY'],
    baseUrlEnvKeys: ['GMI_BASE_URL'],
    modelEnvKeys: ['GMI_MODEL'],
    defaultBaseURL: 'https://api.gmi-serving.com/v1',
    defaultModel: providerModels['gmi'].defaultModel,
    models: providerModels['gmi'].models,
  },
  {
    id: 'minimax',
    label: 'MiniMax',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 117,
    apiKeyEnvKeys: ['MINIMAX_API_KEY'],
    baseUrlEnvKeys: ['MINIMAX_BASE_URL'],
    modelEnvKeys: ['MINIMAX_MODEL'],
    defaultBaseURL: 'https://api.minimax.io/v1',
    defaultModel: providerModels['minimax'].defaultModel,
    models: providerModels['minimax'].models,
  },
  {
    id: 'minimax-cn',
    label: 'MiniMax China',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 118,
    apiKeyEnvKeys: ['MINIMAX_CN_API_KEY'],
    baseUrlEnvKeys: ['MINIMAX_CN_BASE_URL'],
    modelEnvKeys: ['MINIMAX_CN_MODEL'],
    defaultBaseURL: 'https://api.minimaxi.com/v1',
    defaultModel: providerModels['minimax-cn'].defaultModel,
    models: providerModels['minimax-cn'].models,
  },
  {
    id: 'alibaba',
    aliases: ['qwen', 'dashscope'],
    label: 'Alibaba Cloud / DashScope',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 119,
    apiKeyEnvKeys: ['DASHSCOPE_API_KEY', 'ALIBABA_API_KEY'],
    baseUrlEnvKeys: ['DASHSCOPE_BASE_URL', 'ALIBABA_BASE_URL'],
    modelEnvKeys: ['DASHSCOPE_MODEL', 'ALIBABA_MODEL'],
    defaultBaseURL: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    defaultModel: providerModels['alibaba'].defaultModel,
    models: providerModels['alibaba'].models,
  },
  {
    id: 'alibaba-coding-plan',
    aliases: ['alibaba-coding', 'qwen-coding'],
    label: 'Alibaba Coding Plan',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 120,
    apiKeyEnvKeys: ['ALIBABA_CODING_PLAN_API_KEY', 'DASHSCOPE_API_KEY'],
    baseUrlEnvKeys: ['ALIBABA_CODING_PLAN_BASE_URL', 'DASHSCOPE_CODING_BASE_URL'],
    modelEnvKeys: ['ALIBABA_CODING_PLAN_MODEL', 'DASHSCOPE_CODING_MODEL'],
    defaultBaseURL: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    defaultModel: providerModels['alibaba-coding-plan'].defaultModel,
    models: providerModels['alibaba-coding-plan'].models,
  },
  {
    id: 'kilocode',
    aliases: ['kilo-code', 'kilo'],
    label: 'Kilo Code Gateway',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 121,
    apiKeyEnvKeys: ['KILOCODE_API_KEY', 'KILO_API_KEY'],
    baseUrlEnvKeys: ['KILOCODE_BASE_URL', 'KILO_BASE_URL'],
    modelEnvKeys: ['KILOCODE_MODEL', 'KILO_MODEL'],
    defaultBaseURL: 'https://api.kilo.ai/api/gateway',
    defaultModel: providerModels['kilocode'].defaultModel,
    models: providerModels['kilocode'].models,
  },
  {
    id: 'xiaomi',
    aliases: ['mimo', 'xiaomi-mimo'],
    label: 'Xiaomi MiMo',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 122,
    apiKeyEnvKeys: ['XIAOMI_API_KEY'],
    baseUrlEnvKeys: ['XIAOMI_BASE_URL'],
    modelEnvKeys: ['XIAOMI_MODEL'],
    defaultBaseURL: 'https://api.xiaomimimo.com/v1',
    defaultModel: providerModels['xiaomi'].defaultModel,
    models: providerModels['xiaomi'].models,
  },
  {
    id: 'tencent-tokenhub',
    aliases: ['tencent', 'tokenhub', 'tencentmaas'],
    label: 'Tencent TokenHub',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 123,
    apiKeyEnvKeys: ['TOKENHUB_API_KEY', 'TENCENT_TOKENHUB_API_KEY'],
    baseUrlEnvKeys: ['TOKENHUB_BASE_URL', 'TENCENT_TOKENHUB_BASE_URL'],
    modelEnvKeys: ['TOKENHUB_MODEL', 'TENCENT_TOKENHUB_MODEL'],
    defaultBaseURL: 'https://tokenhub.tencentmaas.com/v1',
    defaultModel: providerModels['tencent-tokenhub'].defaultModel,
    models: providerModels['tencent-tokenhub'].models,
  },
  {
    id: 'opencode-zen',
    aliases: ['opencode', 'opencode-zen-api'],
    label: 'OpenCode Zen',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 124,
    apiKeyEnvKeys: ['OPENCODE_ZEN_API_KEY', 'OPENCODE_API_KEY'],
    baseUrlEnvKeys: ['OPENCODE_ZEN_BASE_URL', 'OPENCODE_BASE_URL'],
    modelEnvKeys: ['OPENCODE_ZEN_MODEL', 'OPENCODE_MODEL'],
    defaultBaseURL: 'https://opencode.ai/zen/v1',
    defaultModel: providerModels['opencode-zen'].defaultModel,
    models: providerModels['opencode-zen'].models,
  },
  {
    id: 'opencode-go',
    aliases: ['opencode-go-api'],
    label: 'OpenCode Go',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 125,
    apiKeyEnvKeys: ['OPENCODE_GO_API_KEY'],
    baseUrlEnvKeys: ['OPENCODE_GO_BASE_URL'],
    modelEnvKeys: ['OPENCODE_GO_MODEL'],
    defaultBaseURL: 'https://opencode.ai/zen/go/v1',
    defaultModel: providerModels['opencode-go'].defaultModel,
    models: providerModels['opencode-go'].models,
  },
  {
    id: 'huggingface',
    aliases: ['hf'],
    label: 'Hugging Face',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 127,
    apiKeyEnvKeys: ['HF_TOKEN', 'HUGGINGFACE_API_KEY'],
    baseUrlEnvKeys: ['HF_BASE_URL', 'HUGGINGFACE_BASE_URL'],
    modelEnvKeys: ['HF_MODEL', 'HUGGINGFACE_MODEL'],
    defaultBaseURL: 'https://router.huggingface.co/v1',
    defaultModel: providerModels['huggingface'].defaultModel,
    models: providerModels['huggingface'].models,
  },
  {
    id: 'nvidia',
    aliases: ['nvidia-nim', 'nim'],
    label: 'NVIDIA NIM',
    freeTier: 'free API key, ~40 RPM',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 128,
    apiKeyEnvKeys: ['NVIDIA_API_KEY'],
    baseUrlEnvKeys: ['NVIDIA_BASE_URL', 'NVIDIA_NIM_BASE_URL'],
    modelEnvKeys: ['NVIDIA_MODEL', 'NVIDIA_NIM_MODEL'],
    defaultBaseURL: 'https://integrate.api.nvidia.com/v1',
    // Modèles VÉRIFIÉS par sonde live le 22/08/2026 (scripts/providers/probe-nvidia-nim.py, rapport
    // docs/providers/nvidia-nim-probe-2026-08-22.md) : 8/28 candidats répondent. Le catalogue NVIDIA en
    // liste ~100 mais beaucoup sont en fin de vie (410 Gone : GLM 5.2, MiniMax M2.7, DeepSeek V4, Qwen 3.5,
    // Mistral Small 4/Large 3…) ou introuvables (404 : Kimi K2.6, Nemotron Ultra 253B). Kimi K3 = meilleur
    // compromis qualité (FR excellent, ~4 s) ; Nemotron 3 Nano/Super/Ultra = la famille récente (0,5-1,3 s).
    defaultModel: providerModels['nvidia'].defaultModel,
    models: providerModels['nvidia'].models,
  },
  {
    id: 'ollama-cloud',
    aliases: ['ollama-com'],
    label: 'Ollama Cloud',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 129,
    apiKeyEnvKeys: ['OLLAMA_API_KEY'],
    baseUrlEnvKeys: ['OLLAMA_CLOUD_BASE_URL'],
    modelEnvKeys: ['OLLAMA_CLOUD_MODEL'],
    defaultBaseURL: 'https://ollama.com/v1',
    defaultModel: providerModels['ollama-cloud'].defaultModel,
    models: providerModels['ollama-cloud'].models,
  },
  {
    id: 'stepfun',
    aliases: ['step'],
    label: 'StepFun',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 130,
    apiKeyEnvKeys: ['STEPFUN_API_KEY', 'STEP_API_KEY'],
    baseUrlEnvKeys: ['STEPFUN_BASE_URL', 'STEP_BASE_URL'],
    modelEnvKeys: ['STEPFUN_MODEL', 'STEP_MODEL'],
    defaultBaseURL: 'https://api.stepfun.ai/v1',
    defaultModel: providerModels['stepfun'].defaultModel,
    models: providerModels['stepfun'].models,
  },
  {
    id: 'omniroute',
    aliases: ['omni-route', 'omni'],
    label: 'OmniRoute (local AI gateway)',
    freeTier: 'local gateway to 90+ free tiers',
    // OmniRoute (github.com/diegosouzapw/OmniRoute, MIT) = proxy LOCAL OpenAI-compatible qui
    // agrège 90+ fournisseurs à palier gratuit (NVIDIA NIM, Cerebras, GLM, DeepSeek, Pollinations…)
    // avec bascule automatique sur quota/erreur et compression de prompts (RTK+Caveman).
    // `npm install -g omniroute && omniroute serve` → http://localhost:20128/v1 (pas de clé requise
    // par défaut ; OMNIROUTE_API_KEY si l'utilisateur en a configuré une). Ajouté le 22/08/2026.
    authMode: 'local',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 23,
    apiKeyEnvKeys: ['OMNIROUTE_API_KEY'],
    baseUrlEnvKeys: ['OMNIROUTE_BASE_URL'],
    modelEnvKeys: ['OMNIROUTE_MODEL'],
    defaultBaseURL: 'http://localhost:20128/v1',
    // Les « auto/* » sont des combos routés par OmniRoute (scoring 14 facteurs + cascade
    // abonnement→clé→pas cher→gratuit). `auto/best-free` = la doctrine flotte $0 par défaut ;
    // le catalogue complet (115 ids le 22/08) s'obtient via GET /v1/models sur le serveur.
    defaultModel: providerModels['omniroute'].defaultModel,
    apiKeyPlaceholder: 'omniroute',
    models: providerModels['omniroute'].models,
  },
  // ── Fournisseurs à PALIER GRATUIT importés du catalogue OmniRoute (22/08/2026) ────────────
  // Générés par scripts/providers/import-omniroute-free-catalog.py --curated --ts (liste curée :
  // infra réputée, clé API, OpenAI-compatible, pas de scraper web/ToS). Priorité 300 = jamais
  // auto-sélectionnés devant les fournisseurs historiques ; actifs seulement si <ID>_API_KEY est posé.
  // Les paliers gratuits bougent : re-lancer le script et vérifier live avant de s'y fier.
  {
    id: 'ai21',
    label: 'AI21 Labs',
    freeTier: '$10 trial credits on signup (valid 3 months), no credit card required',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 300,
    apiKeyEnvKeys: ['AI21_API_KEY'],
    baseUrlEnvKeys: ['AI21_BASE_URL'],
    modelEnvKeys: ['AI21_MODEL'],
    defaultBaseURL: 'https://api.ai21.com/studio/v1',
    defaultModel: providerModels['ai21'].defaultModel,
    models: providerModels['ai21'].models,
  },
  {
    id: 'ant-ling',
    label: 'Ant Ling / Ring (inclusionAI)',
    freeTier: '500,000 free tokens/day (resets 02:00 UTC+8, no rollover)',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 300,
    apiKeyEnvKeys: ['ANT_LING_API_KEY'],
    baseUrlEnvKeys: ['ANT_LING_BASE_URL'],
    modelEnvKeys: ['ANT_LING_MODEL'],
    defaultBaseURL: 'https://api.ant-ling.com/v1',
    defaultModel: providerModels['ant-ling'].defaultModel,
    models: providerModels['ant-ling'].models,
  },
  {
    id: 'cerebras',
    label: 'Cerebras',
    freeTier: '1M tokens/day, 30K TPM, 5 RPM; no credit card',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 300,
    apiKeyEnvKeys: ['CEREBRAS_API_KEY'],
    baseUrlEnvKeys: ['CEREBRAS_BASE_URL'],
    modelEnvKeys: ['CEREBRAS_MODEL'],
    defaultBaseURL: 'https://api.cerebras.ai/v1',
    defaultModel: providerModels['cerebras'].defaultModel,
    models: providerModels['cerebras'].models,
  },
  {
    id: 'cohere',
    label: 'Cohere',
    freeTier: '1,000 API calls/month; no credit card',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 300,
    apiKeyEnvKeys: ['COHERE_API_KEY'],
    baseUrlEnvKeys: ['COHERE_BASE_URL'],
    modelEnvKeys: ['COHERE_MODEL'],
    defaultBaseURL: 'https://api.cohere.com/compatibility/v1',
    defaultModel: providerModels['cohere'].defaultModel,
    models: providerModels['cohere'].models,
  },
  {
    id: 'deepinfra',
    label: 'DeepInfra',
    freeTier: 'free signup credits for API testing and model exploration',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 300,
    apiKeyEnvKeys: ['DEEPINFRA_API_KEY'],
    baseUrlEnvKeys: ['DEEPINFRA_BASE_URL'],
    modelEnvKeys: ['DEEPINFRA_MODEL'],
    defaultBaseURL: 'https://api.deepinfra.com/v1/openai',
    defaultModel: providerModels['deepinfra'].defaultModel,
    models: providerModels['deepinfra'].models,
  },
  {
    id: 'featherless-ai',
    label: 'Featherless AI',
    freeTier: 'free tier, no credit card required',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 300,
    apiKeyEnvKeys: ['FEATHERLESS_AI_API_KEY'],
    baseUrlEnvKeys: ['FEATHERLESS_AI_BASE_URL'],
    modelEnvKeys: ['FEATHERLESS_AI_MODEL'],
    defaultBaseURL: 'https://api.featherless.ai/v1',
    defaultModel: providerModels['featherless-ai'].defaultModel,
    models: providerModels['featherless-ai'].models,
  },
  {
    id: 'friendliai',
    label: 'FriendliAI',
    freeTier: 'free serverless inference tier, no credit card required',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 300,
    apiKeyEnvKeys: ['FRIENDLIAI_API_KEY'],
    baseUrlEnvKeys: ['FRIENDLIAI_BASE_URL'],
    modelEnvKeys: ['FRIENDLIAI_MODEL'],
    defaultBaseURL: 'https://api.friendli.ai/serverless/v1',
    defaultModel: providerModels['friendliai'].defaultModel,
    models: providerModels['friendliai'].models,
  },
  {
    id: 'hyperbolic',
    label: 'Hyperbolic',
    freeTier: '$1-5 trial credits on signup for serverless inference',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 300,
    apiKeyEnvKeys: ['HYPERBOLIC_API_KEY'],
    baseUrlEnvKeys: ['HYPERBOLIC_BASE_URL'],
    modelEnvKeys: ['HYPERBOLIC_MODEL'],
    defaultBaseURL: 'https://api.hyperbolic.xyz/v1',
    defaultModel: providerModels['hyperbolic'].defaultModel,
    models: providerModels['hyperbolic'].models,
  },
  {
    id: 'inception',
    label: 'Inception',
    freeTier: '10M free tokens on signup, no credit card required',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 300,
    apiKeyEnvKeys: ['INCEPTION_API_KEY'],
    baseUrlEnvKeys: ['INCEPTION_BASE_URL'],
    modelEnvKeys: ['INCEPTION_MODEL'],
    defaultBaseURL: 'https://api.inceptionlabs.ai/v1',
    defaultModel: providerModels['inception'].defaultModel,
    models: providerModels['inception'].models,
  },
  {
    id: 'inference-net',
    label: 'Inference.net',
    freeTier: '$25 signup credits plus research grants',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 300,
    apiKeyEnvKeys: ['INFERENCE_NET_API_KEY'],
    baseUrlEnvKeys: ['INFERENCE_NET_BASE_URL'],
    modelEnvKeys: ['INFERENCE_NET_MODEL'],
    defaultBaseURL: 'https://api.inference.net/v1',
    defaultModel: providerModels['inference-net'].defaultModel,
    models: providerModels['inference-net'].models,
  },
  {
    id: 'internlm',
    label: 'InternLM (Intern-S1)',
    freeTier: '~1M input / 3M output tokens monthly (~10 RPM)',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 300,
    apiKeyEnvKeys: ['INTERNLM_API_KEY'],
    baseUrlEnvKeys: ['INTERNLM_BASE_URL'],
    modelEnvKeys: ['INTERNLM_MODEL'],
    defaultBaseURL: 'https://chat.intern-ai.org.cn/api/v1',
    defaultModel: providerModels['internlm'].defaultModel,
    models: providerModels['internlm'].models,
  },
  {
    id: 'liquid',
    label: 'Liquid AI',
    freeTier: 'free LFM2.5-1.2B Thinking and Instruct models',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 300,
    apiKeyEnvKeys: ['LIQUID_API_KEY'],
    baseUrlEnvKeys: ['LIQUID_BASE_URL'],
    modelEnvKeys: ['LIQUID_MODEL'],
    defaultBaseURL: 'https://inference.liquid.ai/v1',
    defaultModel: providerModels['liquid'].defaultModel,
    models: providerModels['liquid'].models,
  },
  {
    id: 'longcat',
    label: 'LongCat AI',
    freeTier: 'one-time 10M-token grant after signup and KYC verification',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 300,
    apiKeyEnvKeys: ['LONGCAT_API_KEY'],
    baseUrlEnvKeys: ['LONGCAT_BASE_URL'],
    modelEnvKeys: ['LONGCAT_MODEL'],
    defaultBaseURL: 'https://api.longcat.chat/openai/v1',
    defaultModel: providerModels['longcat'].defaultModel,
    models: providerModels['longcat'].models,
  },
  {
    id: 'modelscope',
    label: 'ModelScope',
    freeTier: 'free API-Inference tier, Alibaba account required',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 300,
    apiKeyEnvKeys: ['MODELSCOPE_API_KEY'],
    baseUrlEnvKeys: ['MODELSCOPE_BASE_URL'],
    modelEnvKeys: ['MODELSCOPE_MODEL'],
    defaultBaseURL: 'https://api-inference.modelscope.cn/v1',
    defaultModel: providerModels['modelscope'].defaultModel,
    models: providerModels['modelscope'].models,
  },
  {
    id: 'nscale',
    label: 'nScale',
    freeTier: '$5 signup credits for inference testing',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 300,
    apiKeyEnvKeys: ['NSCALE_API_KEY'],
    baseUrlEnvKeys: ['NSCALE_BASE_URL'],
    modelEnvKeys: ['NSCALE_MODEL'],
    defaultBaseURL: 'https://inference.api.nscale.com/v1',
    defaultModel: providerModels['nscale'].defaultModel,
    models: providerModels['nscale'].models,
  },
  {
    id: 'openadapter',
    label: 'OpenAdapter',
    freeTier: '15+ open-source models with daily quota, no credit card',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 300,
    apiKeyEnvKeys: ['OPENADAPTER_API_KEY'],
    baseUrlEnvKeys: ['OPENADAPTER_BASE_URL'],
    modelEnvKeys: ['OPENADAPTER_MODEL'],
    defaultBaseURL: 'https://api.openadapter.in/v1',
    defaultModel: providerModels['openadapter'].defaultModel,
    models: providerModels['openadapter'].models,
  },
  {
    id: 'pioneer',
    label: 'Pioneer AI',
    freeTier: '$75 usage credits, no credit card required',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 300,
    apiKeyEnvKeys: ['PIONEER_API_KEY'],
    baseUrlEnvKeys: ['PIONEER_BASE_URL'],
    modelEnvKeys: ['PIONEER_MODEL'],
    defaultBaseURL: 'https://api.pioneer.ai/v1',
    defaultModel: providerModels['pioneer'].defaultModel,
    models: providerModels['pioneer'].models,
  },
  {
    id: 'reka',
    label: 'Reka',
    freeTier: '$10/month recurring API credits',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 300,
    apiKeyEnvKeys: ['REKA_API_KEY'],
    baseUrlEnvKeys: ['REKA_BASE_URL'],
    modelEnvKeys: ['REKA_MODEL'],
    defaultBaseURL: 'https://api.reka.ai/v1',
    defaultModel: providerModels['reka'].defaultModel,
    models: providerModels['reka'].models,
  },
  {
    id: 'sambanova',
    label: 'SambaNova',
    freeTier: '$5 signup credits (valid 30 days), no credit card required',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 300,
    apiKeyEnvKeys: ['SAMBANOVA_API_KEY'],
    baseUrlEnvKeys: ['SAMBANOVA_BASE_URL'],
    modelEnvKeys: ['SAMBANOVA_MODEL'],
    defaultBaseURL: 'https://api.sambanova.ai/v1',
    defaultModel: providerModels['sambanova'].defaultModel,
    models: providerModels['sambanova'].models,
  },
  {
    id: 'sarvam',
    label: 'Sarvam AI',
    freeTier: '₹1,000 signup credits, never expire',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 300,
    apiKeyEnvKeys: ['SARVAM_API_KEY'],
    baseUrlEnvKeys: ['SARVAM_BASE_URL'],
    modelEnvKeys: ['SARVAM_MODEL'],
    defaultBaseURL: 'https://api.sarvam.ai/v1',
    defaultModel: providerModels['sarvam'].defaultModel,
    models: providerModels['sarvam'].models,
  },
  {
    id: 'scaleway',
    label: 'Scaleway AI',
    freeTier: '1M free tokens for new accounts',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 300,
    apiKeyEnvKeys: ['SCALEWAY_API_KEY'],
    baseUrlEnvKeys: ['SCALEWAY_BASE_URL'],
    modelEnvKeys: ['SCALEWAY_MODEL'],
    defaultBaseURL: 'https://api.scaleway.ai/v1',
    defaultModel: providerModels['scaleway'].defaultModel,
    models: providerModels['scaleway'].models,
  },
  {
    id: 'tokenrouter',
    label: 'TokenRouter',
    freeTier: 'free tier includes MiniMax 3',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 300,
    apiKeyEnvKeys: ['TOKENROUTER_API_KEY'],
    baseUrlEnvKeys: ['TOKENROUTER_BASE_URL'],
    modelEnvKeys: ['TOKENROUTER_MODEL'],
    defaultBaseURL: 'https://api.tokenrouter.com/v1',
    defaultModel: providerModels['tokenrouter'].defaultModel,
    models: providerModels['tokenrouter'].models,
  },
  {
    id: 'typhoon',
    label: 'Typhoon',
    freeTier: 'free API key, 5 req/s and 200 req/m',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 300,
    apiKeyEnvKeys: ['TYPHOON_API_KEY'],
    baseUrlEnvKeys: ['TYPHOON_BASE_URL'],
    modelEnvKeys: ['TYPHOON_MODEL'],
    defaultBaseURL: 'https://api.opentyphoon.ai/v1',
    defaultModel: providerModels['typhoon'].defaultModel,
    models: providerModels['typhoon'].models,
  },
  {
    id: 'zenmux',
    label: 'ZenMux',
    freeTier: 'free Gemini 3 Flash, DeepSeek V3.2, Grok 4.1 Fast, Mistral Large, and more',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 300,
    apiKeyEnvKeys: ['ZENMUX_API_KEY'],
    baseUrlEnvKeys: ['ZENMUX_BASE_URL'],
    modelEnvKeys: ['ZENMUX_MODEL'],
    defaultBaseURL: 'https://zenmux.ai/api/v1',
    defaultModel: providerModels['zenmux'].defaultModel,
    models: providerModels['zenmux'].models,
  },
  {
    id: 'vllm',
    label: 'vLLM',
    freeTier: 'local, $0',
    authMode: 'local',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 22,
    apiKeyEnvKeys: ['VLLM_API_KEY'],
    baseUrlEnvKeys: ['VLLM_BASE_URL'],
    modelEnvKeys: ['VLLM_MODEL'],
    defaultBaseURL: 'http://localhost:8000/v1',
    defaultModel: providerModels['vllm'].defaultModel,
    apiKeyPlaceholder: 'vllm',
    models: providerModels['vllm'].models,
  },
  {
    id: 'custom',
    aliases: ['openai-compatible', 'custom-openai'],
    label: 'Custom OpenAI-compatible',
    authMode: 'api-key',
    apiMode: 'openai-compatible',
    runtimeSupport: 'direct',
    priority: 300,
    apiKeyEnvKeys: ['CODEBUDDY_API_KEY', 'CUSTOM_PROVIDER_API_KEY'],
    baseUrlEnvKeys: ['CODEBUDDY_BASE_URL', 'CUSTOM_PROVIDER_BASE_URL'],
    modelEnvKeys: ['CODEBUDDY_MODEL', 'CUSTOM_PROVIDER_MODEL'],
    defaultBaseURL: 'http://localhost:8000/v1',
    defaultModel: providerModels['custom'].defaultModel,
    models: providerModels['custom'].models,
  },
  {
    id: 'azure',
    aliases: ['azure-openai', 'azure_openai'],
    label: 'Azure OpenAI',
    authMode: 'api-key',
    apiMode: 'azure-openai',
    runtimeSupport: 'plugin-native',
    priority: 400,
    apiKeyEnvKeys: ['AZURE_OPENAI_API_KEY', 'AZURE_OPENAI_AD_TOKEN'],
    baseUrlEnvKeys: ['AZURE_OPENAI_ENDPOINT'],
    modelEnvKeys: ['AZURE_OPENAI_DEPLOYMENT', 'AZURE_OPENAI_MODEL'],
    defaultBaseURL: 'https://<resource>.openai.azure.com',
    defaultModel: providerModels['azure'].defaultModel,
    models: providerModels['azure'].models,
    notes: 'Bundled plugin transport: src/plugins/bundled/azure-provider.ts',
  },
  {
    id: 'bedrock',
    aliases: ['aws-bedrock', 'amazon-bedrock'],
    label: 'AWS Bedrock',
    authMode: 'api-key',
    apiMode: 'aws-bedrock',
    runtimeSupport: 'plugin-native',
    priority: 401,
    apiKeyEnvKeys: ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_PROFILE'],
    baseUrlEnvKeys: ['AWS_BEDROCK_REGION', 'AWS_REGION'],
    modelEnvKeys: ['AWS_BEDROCK_MODEL', 'BEDROCK_MODEL'],
    defaultBaseURL: 'https://bedrock-runtime.<region>.amazonaws.com',
    defaultModel: providerModels['bedrock'].defaultModel,
    models: providerModels['bedrock'].models,
    notes: 'Bundled plugin transport: src/plugins/bundled/bedrock-provider.ts',
  },
  {
    id: 'copilot',
    aliases: ['github-copilot', 'github_copilot'],
    label: 'GitHub Copilot',
    authMode: 'oauth',
    apiMode: 'copilot-chat',
    runtimeSupport: 'plugin-native',
    priority: 402,
    apiKeyEnvKeys: ['GITHUB_COPILOT_TOKEN', 'COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'],
    baseUrlEnvKeys: [],
    modelEnvKeys: ['COPILOT_MODEL'],
    defaultBaseURL: 'https://api.githubcopilot.com',
    defaultModel: providerModels['copilot'].defaultModel,
    models: providerModels['copilot'].models,
    notes: 'Bundled plugin transport: src/plugins/bundled/copilot-provider.ts',
  },
];

export const PLUGIN_NATIVE_PROVIDER_IDS = ['azure', 'bedrock', 'copilot'] as const;

export function getRuntimeProviderCatalog(): RuntimeProviderCatalogEntry[] {
  return [...RUNTIME_PROVIDER_CATALOG];
}

export function getDirectRuntimeProviderCatalog(): RuntimeProviderCatalogEntry[] {
  return RUNTIME_PROVIDER_CATALOG.filter((entry) => entry.runtimeSupport === 'direct');
}

export function getPluginNativeRuntimeProviderCatalog(): RuntimeProviderCatalogEntry[] {
  return RUNTIME_PROVIDER_CATALOG.filter((entry) => entry.runtimeSupport === 'plugin-native');
}

export function findRuntimeProvider(idOrAlias: string | undefined | null): RuntimeProviderCatalogEntry | undefined {
  if (!idOrAlias) return undefined;
  const normalized = normalizeProviderId(idOrAlias);
  return RUNTIME_PROVIDER_CATALOG.find((entry) => {
    if (entry.id === normalized) return true;
    return entry.aliases?.some((alias) => normalizeProviderId(alias) === normalized) ?? false;
  });
}

/** Provider served at this address: the one configured there, else the one whose official address it is. */
export function findRuntimeProviderByBaseURL(
  baseURL: string | undefined | null,
  env: EnvLike = process.env,
): RuntimeProviderCatalogEntry | undefined {
  if (!baseURL) return undefined;
  const direct = getDirectRuntimeProviderCatalog();
  const configuredAt = (entry: RuntimeProviderCatalogEntry): boolean => {
    const configured = firstEnvValue(env, entry.baseUrlEnvKeys);
    return Boolean(configured) && isSameDestination(normalizeProviderBaseURL(configured ?? '', entry), baseURL);
  };
  return direct.find(configuredAt)
    ?? direct.find((entry) => entry.id !== 'custom' && isSameDestination(entry.defaultBaseURL, baseURL));
}

export function resolveProviderFromCatalog(
  options: ProviderCatalogResolveOptions = {},
): ResolvedRuntimeProvider | null {
  const env = options.env ?? process.env;
  const override = normalizeProviderId(options.providerOverride ?? env.CODEBUDDY_PROVIDER);

  if (override) {
    const entry = findRuntimeProvider(override);
    if (!entry || entry.runtimeSupport !== 'direct') return null;
    return resolveEntry(entry, env, 'override', options);
  }

  if (options.hasChatGptOAuth) {
    const chatgpt = findRuntimeProvider('chatgpt');
    if (chatgpt) return resolveEntry(chatgpt, env, 'oauth', options);
  }

  // Imported free-tier providers (priority >= 300) are NEVER auto-selected: a stray COHERE_/CEREBRAS_/…
  // _API_KEY exported for another tool must not hijack detection away from a configured custom endpoint
  // or a historical provider. They stay fully usable when chosen explicitly (CODEBUDDY_PROVIDER, --profile,
  // `buddy provider use <id>`).
  const ordered = getDirectRuntimeProviderCatalog()
    .filter((entry) => entry.id !== 'chatgpt' && entry.id !== 'custom' && entry.priority < AUTO_DETECT_PRIORITY_CEILING)
    .sort((a, b) => a.priority - b.priority);

  for (const entry of ordered) {
    if (!isEntryConfigured(entry, env)) continue;
    return resolveEntry(entry, env, 'environment', options);
  }

  const custom = findRuntimeProvider('custom');
  if (custom && isEntryConfigured(custom, env)) {
    return resolveEntry(custom, env, 'environment', options);
  }

  return null;
}

export function resolvePluginRuntimeProvider(
  idOrAlias: string,
  env: EnvLike = process.env,
): ResolvedPluginRuntimeProvider | null {
  const entry = findRuntimeProvider(idOrAlias);
  if (!entry || entry.runtimeSupport !== 'plugin-native') return null;

  const baseURL = resolvePluginBaseURL(entry, env);
  const defaultModel = firstEnvValue(env, entry.modelEnvKeys) || entry.defaultModel;
  const credentialSources = [
    ...entry.apiKeyEnvKeys.filter((key) => hasAnyEnvValue(env, [key])),
    ...entry.baseUrlEnvKeys.filter((key) => hasAnyEnvValue(env, [key])),
  ];

  return {
    provider: entry.id,
    label: entry.label,
    apiMode: entry.apiMode,
    authMode: entry.authMode,
    runtimeSupport: 'plugin-native',
    pluginId: `bundled-${entry.id === 'azure' ? 'azure-openai' : entry.id}`,
    configured: isProviderConfigured(entry, env, false),
    credentialSources,
    ...(baseURL ? { baseURL } : {}),
    defaultModel,
    ...(entry.notes ? { notes: entry.notes } : {}),
  };
}

export function getProviderEnvSummary(entry: RuntimeProviderCatalogEntry): string {
  if (entry.id === 'chatgpt') return 'CODEBUDDY_CHATGPT_OAUTH';
  if (entry.authMode === 'local' && entry.baseUrlEnvKeys.length > 0) {
    return entry.baseUrlEnvKeys.join(' | ');
  }
  if (entry.apiKeyEnvKeys.length > 0) return entry.apiKeyEnvKeys.join(' | ');
  if (entry.baseUrlEnvKeys.length > 0) return entry.baseUrlEnvKeys.join(' | ');
  return 'none';
}

export function isProviderConfigured(
  entry: RuntimeProviderCatalogEntry,
  env: EnvLike = process.env,
  hasChatGptOAuth = false,
): boolean {
  if (entry.id === 'chatgpt') return hasChatGptOAuth;
  return isEntryConfigured(entry, env);
}

function resolveEntry(
  entry: RuntimeProviderCatalogEntry,
  env: EnvLike,
  source: ResolvedRuntimeProvider['source'],
  options: ProviderCatalogResolveOptions,
): ResolvedRuntimeProvider | null {
  if (entry.id === 'chatgpt' && !options.hasChatGptOAuth) {
    return null;
  }

  const apiKey = firstEnvValue(env, entry.apiKeyEnvKeys) || entry.apiKeyPlaceholder || '';
  const baseURL = normalizeProviderBaseURL(
    firstEnvValue(env, entry.baseUrlEnvKeys) || entry.defaultBaseURL,
    entry,
  );
  // The fleet checks the legacy GROK_MODEL fallback for compatibility.
  const modelEnvKeys = entry.id === 'ollama'
    ? entry.modelEnvKeys.filter(key => key !== 'GROK_MODEL')
    : entry.modelEnvKeys;
  const defaultModel = firstEnvValue(env, modelEnvKeys) || entry.defaultModel;

  if (options.requireConfigured && !apiKey && entry.authMode === 'api-key') {
    return null;
  }

  return {
    provider: entry.id,
    label: entry.label,
    apiMode: entry.apiMode,
    authMode: entry.authMode,
    apiKey,
    baseURL,
    defaultModel,
    source,
  };
}

function isEntryConfigured(entry: RuntimeProviderCatalogEntry, env: EnvLike): boolean {
  if (entry.runtimeSupport === 'plugin-native') {
    if (entry.id === 'azure') {
      return hasAnyEnvValue(env, ['AZURE_OPENAI_ENDPOINT'])
        && hasAnyEnvValue(env, ['AZURE_OPENAI_API_KEY', 'AZURE_OPENAI_AD_TOKEN']);
    }
    if (entry.id === 'bedrock') {
      return hasAnyEnvValue(env, ['AWS_BEDROCK_REGION', 'AWS_REGION'])
        && hasAnyEnvValue(env, ['AWS_ACCESS_KEY_ID'])
        && hasAnyEnvValue(env, ['AWS_SECRET_ACCESS_KEY']);
    }
    if (entry.id === 'copilot') {
      return hasAnyEnvValue(env, ['GITHUB_COPILOT_TOKEN', 'COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN']);
    }
  }

  if (entry.authMode === 'local') {
    return hasAnyEnvValue(env, entry.baseUrlEnvKeys);
  }

  if (entry.authMode === 'api-key') {
    return hasAnyEnvValue(env, entry.apiKeyEnvKeys);
  }

  return false;
}

function firstEnvValue(env: EnvLike, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = env[key]?.trim();
    if (value) return value;
  }
  return undefined;
}

function hasAnyEnvValue(env: EnvLike, keys: string[]): boolean {
  return firstEnvValue(env, keys) !== undefined;
}

function normalizeProviderId(value: string | undefined | null): string {
  return (value ?? '').trim().toLowerCase().replace(/^bundled-/, '');
}

/** Entries at or above this priority (imported free tiers) are opt-in only: excluded from env auto-detection. */
export const AUTO_DETECT_PRIORITY_CEILING = 300;

// Old settings writers seeded xAI even when a local runtime had been selected.
export function savedProviderAddress(provider?: string, address?: string): string | undefined {
  const entry = findRuntimeProvider(provider);
  if (entry?.authMode === 'local' && isSameDestination(address, DEFAULT_BASE_URL)) return undefined;
  // Run as a program: an address left in the file is the one of the previous provider.
  if (entry && !/^https?:\/\//i.test(entry.defaultBaseURL)) return undefined;
  return address;
}

export function normalizeProviderBaseURL(value: string, entry: RuntimeProviderCatalogEntry): string {
  if (entry.id === 'lemonade') {
    const host = value.trim().replace(/\/+$/, '');
    const url = /^https?:\/\//i.test(host) ? host : `http://${host}`;
    return /^https?:\/\/[^/]+$/i.test(url) ? `${url}/api/v1` : normalizeLocalV1BaseURL(url);
  }
  const v1Local = entry.id === 'ollama' || entry.id === 'lmstudio' || entry.id === 'vllm' || entry.id === 'omniroute';
  return v1Local ? normalizeLocalV1BaseURL(value) : value.trim().replace(/\/+$/, '');
}

function resolvePluginBaseURL(entry: RuntimeProviderCatalogEntry, env: EnvLike): string | undefined {
  if (entry.id === 'azure') {
    return firstEnvValue(env, ['AZURE_OPENAI_ENDPOINT'])?.replace(/\/+$/, '');
  }
  if (entry.id === 'bedrock') {
    const region = firstEnvValue(env, ['AWS_BEDROCK_REGION', 'AWS_REGION']);
    return region ? `https://bedrock-runtime.${region}.amazonaws.com` : undefined;
  }
  return entry.defaultBaseURL;
}
