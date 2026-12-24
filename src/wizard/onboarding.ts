import { checkAutomaticNetwork } from '../providers/model-egress.js';
import { findRuntimeProvider } from '../providers/provider-catalog.js';
import { fallbackData } from '../config/model-fallbacks.js';
import { getAnthropicModel } from '../config/model-defaults.js';
import { getStartupProviderModels } from '../config/provider-model-data.js';
import { getOllamaBaseUrl, getOllamaV1BaseUrl } from '../utils/ollama-url.js';
import * as readline from 'readline';
import { spawn } from 'child_process';
import { existsSync, readFileSync, mkdirSync } from 'fs';
import { writeJsonAtomicSync } from '../utils/atomic-write.js';
import { isAbsolute, join, resolve } from 'path';
import {
  getValidationConfigForGuide,
  validateProviderKey,
  type ProviderOnboardingConfig,
} from './provider-onboarding.js';
import {
  detectEnvironment,
  renderDetectionSummary,
  localModelPurpose,
  type OllamaModelCandidate,
  type EnvironmentSnapshot,
} from './environment-detection.js';
import {
  availableMemoryBytes,
  buildLocalModelChoices,
  localModelChoiceNote,
} from './local-model-ranking.js';

export interface OnboardingResult {
  provider: string;
  apiKey: string;
  model: string;
  ttsEnabled: boolean;
  ttsProvider?: string;
  authMode?: OnboardingAuthMode;
  recommendedNextCommands?: string[];
}

const providerModels = getStartupProviderModels();

export const NON_INTERACTIVE_ONBOARDING_MESSAGE = [
  'Code Buddy onboarding needs an interactive terminal.',
  '',
  'Run `buddy onboard` from a terminal (not a pipe or CI job), or configure a provider non-interactively:',
  `  buddy doctor --fix          local Ollama: selects an installed tool-capable model (pulls ${providerModels.ollama.defaultModel} if none)`,
  '  export OPENAI_API_KEY=...   or ANTHROPIC_API_KEY, GROK_API_KEY, GEMINI_API_KEY',
  '  buddy login                 ChatGPT subscription: needs a graphical desktop and a browser',
  'Then check with `buddy doctor` and run the demo with `buddy try`.',
].join('\n');

export function isInteractiveTerminal(
  input: { isTTY?: boolean },
  output: { isTTY?: boolean },
): boolean {
  return input.isTTY === true && output.isTTY === true;
}

export type OnboardingAuthMode = 'oauth' | 'api-key' | 'local';

export interface OnboardingProviderGuide {
  id: string;
  label: string;
  authMode: OnboardingAuthMode;
  envVar: string;
  defaultModel: string;
  /** Inference base URL — persisted so the chosen provider resolves on the
   *  next run (the provider strategy in client.ts is picked from baseURL). */
  baseURL?: string;
  setupCommand?: string;
  verifyCommand: string;
  help: string;
}

export interface OnboardingPhase {
  id: string;
  title: string;
  hermesPhase: string;
  codeBuddyAction: string;
  successCheck: string;
}

export const PROVIDER_ENV_MAP: Record<string, string> = {
  chatgpt: '',
  grok: 'GROK_API_KEY',
  claude: 'ANTHROPIC_API_KEY',
  gemini: 'GEMINI_API_KEY',
  openai: 'OPENAI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
  ollama: '',
  lmstudio: '',
};

const onboardingModels = {
  chatgpt: providerModels.chatgpt.defaultModel,
  grok: fallbackData.onboarding.grok,
  claude: getAnthropicModel(),
  gemini: fallbackData.onboarding.gemini,
  openai: providerModels.openai.defaultModel,
  openrouter: fallbackData.onboarding.openrouter,
  ollama: providerModels.ollama.defaultModel,
  lmstudio: 'default',
};

export const PROVIDER_DEFAULT_MODEL: Record<string, string> = onboardingModels;

export const PROVIDER_AUTH_MODE: Record<string, OnboardingAuthMode> = {
  chatgpt: 'oauth',
  grok: 'api-key',
  claude: 'api-key',
  gemini: 'api-key',
  openai: 'api-key',
  openrouter: 'api-key',
  ollama: 'local',
  lmstudio: 'local',
};

export const PROVIDER_GUIDES: OnboardingProviderGuide[] = [
  {
    id: 'chatgpt',
    label: 'ChatGPT subscription — recommended (OAuth, no API key, $0 marginal cost)',
    authMode: 'oauth',
    envVar: '',
    defaultModel: onboardingModels.chatgpt,
    baseURL: findRuntimeProvider('chatgpt')?.defaultBaseURL,
    setupCommand: 'buddy login',
    verifyCommand: 'buddy whoami',
    help: 'One browser login unlocks the ChatGPT-backed Codex route; no OPENAI_API_KEY is required.',
  },
  {
    id: 'ollama',
    label: 'Ollama local model — free and private',
    authMode: 'local',
    envVar: '',
    defaultModel: onboardingModels.ollama,
    baseURL: getOllamaV1BaseUrl(),
    setupCommand: 'ollama serve',
    verifyCommand: `curl ${getOllamaBaseUrl()}/api/tags`,
    help: `Run Ollama locally and pull a model that can call tools, for example: ollama pull ${onboardingModels.ollama}`,
  },
  {
    id: 'grok',
    label: 'Grok / xAI API key',
    authMode: 'api-key',
    envVar: 'GROK_API_KEY',
    defaultModel: onboardingModels.grok,
    baseURL: 'https://api.x.ai/v1',
    verifyCommand: 'buddy doctor',
    help: 'Set GROK_API_KEY in your shell or secret manager.',
  },
  {
    id: 'claude',
    label: 'Anthropic Claude API key',
    authMode: 'api-key',
    envVar: 'ANTHROPIC_API_KEY',
    defaultModel: getAnthropicModel(),
    baseURL: 'https://api.anthropic.com/v1',
    verifyCommand: 'buddy doctor',
    help: 'Set ANTHROPIC_API_KEY in your shell or secret manager.',
  },
  {
    id: 'gemini',
    label: 'Google Gemini API key',
    authMode: 'api-key',
    envVar: 'GEMINI_API_KEY',
    defaultModel: onboardingModels.gemini,
    baseURL: 'https://generativelanguage.googleapis.com/v1beta',
    verifyCommand: 'buddy doctor',
    help: 'Set GEMINI_API_KEY in your shell or secret manager.',
  },
  {
    id: 'openai',
    label: 'OpenAI API key',
    authMode: 'api-key',
    envVar: 'OPENAI_API_KEY',
    defaultModel: onboardingModels.openai,
    baseURL: 'https://api.openai.com/v1',
    verifyCommand: 'buddy doctor',
    help: 'Set OPENAI_API_KEY (https://platform.openai.com/api-keys).',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter API key',
    authMode: 'api-key',
    envVar: 'OPENROUTER_API_KEY',
    defaultModel: onboardingModels.openrouter,
    baseURL: 'https://openrouter.ai/api/v1',
    verifyCommand: 'buddy doctor',
    help: 'Set OPENROUTER_API_KEY (https://openrouter.ai/keys).',
  },
  {
    id: 'lmstudio',
    label: 'LM Studio local server',
    authMode: 'local',
    envVar: '',
    defaultModel: 'default',
    baseURL: 'http://localhost:1234/v1',
    verifyCommand: 'curl http://localhost:1234/v1/models',
    help: 'Start the LM Studio local server before launching Code Buddy.',
  },
];

export const ONBOARDING_PHASES: OnboardingPhase[] = [
  {
    id: 'install',
    title: 'Install and diagnose',
    hermesPhase: 'Install Hermes Agent, then run doctor when anything looks off.',
    codeBuddyAction: 'Install Code Buddy, then run buddy doctor.',
    successCheck: 'doctor reports Node.js and core dependencies as usable.',
  },
  {
    id: 'provider',
    title: 'Choose provider and authenticate',
    hermesPhase: 'Choose a provider; the fastest path is hermes setup --portal.',
    codeBuddyAction: 'Prefer buddy login for ChatGPT OAuth, or configure an API/local provider.',
    successCheck: 'buddy whoami or buddy doctor confirms the selected credential source.',
  },
  {
    id: 'first-chat',
    title: 'Run a verifiable first chat',
    hermesPhase: 'Start the CLI/TUI and ask a specific prompt with observable success.',
    codeBuddyAction: 'With ChatGPT or Ollama, run buddy try for a coding demo; duration depends on the model.',
    successCheck: 'The agent completes FizzBuzz in isolation, then the provided tests and independent checks pass.',
  },
  {
    id: 'session-resume',
    title: 'Verify session resume',
    hermesPhase: 'Run --continue before moving to advanced workflows.',
    codeBuddyAction: 'Run buddy --continue or buddy session list.',
    successCheck: 'the previous session is visible and resumable.',
  },
  {
    id: 'next-layer',
    title: 'Add the next layer',
    hermesPhase: 'Only after base chat works, add tools, skills, gateway, MCP, voice, or sandboxing.',
    codeBuddyAction: 'Pick one: buddy --init, buddy server, buddy skills, Cowork, Fleet, companion, or sandbox mode.',
    successCheck: 'the selected layer has a doctor/status command or a focused smoke prompt.',
  },
];

const TTS_PROVIDERS = ['piper', 'espeak', 'say', 'audioreader'];

class OnboardingCancelled extends Error {}

function ask(rl: readline.Interface, question: string, defaultValue?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const onClose = () => reject(new OnboardingCancelled('Setup cancelled.'));
    rl.once('close', onClose);
    const suffix = defaultValue ? ` [${defaultValue}]` : '';
    rl.question(`  ${question}${suffix}: `, (answer) => {
      rl.removeListener('close', onClose);
      resolve(answer.trim() || defaultValue || '');
    });
  });
}

async function askChoice(rl: readline.Interface, question: string, choices: string[], defaultIdx: number): Promise<string> {
  console.log(`\n  ${question}`);
  choices.forEach((c, i) => console.log(`    ${i + 1}. ${c}${i === defaultIdx ? ' (default)' : ''}`));
  while (true) {
    const answer = await ask(rl, 'Choice', String(defaultIdx + 1));
    const idx = Number(answer) - 1;
    if (/^\d+$/.test(answer) && Number.isInteger(idx) && idx >= 0 && idx < choices.length) {
      return choices[idx]!;
    }
    console.log(`  Please enter a number from 1 to ${choices.length}.`);
  }
}

/** Read a secret without echoing it (masks keystrokes with '*'). The captured
 *  value is always correct regardless of echo; masking is cosmetic, and falls
 *  back to a visible prompt if the terminal doesn't support muting. */
function askSecret(rl: readline.Interface, question: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const onClose = () => reject(new OnboardingCancelled('Setup cancelled.'));
    rl.once('close', onClose);
    const rlAny = rl as unknown as { _writeToOutput?: (s: string) => void };
    const original = rlAny._writeToOutput?.bind(rl);
    let muted = false;
    if (typeof original === 'function') {
      rlAny._writeToOutput = (str: string) => {
        if (!muted || /[\r\n]/.test(str)) original(str);
        else original('*'.repeat(str.length || 1));
      };
    }
    rl.question(`  ${question}: `, (answer) => {
      rl.removeListener('close', onClose);
      if (typeof original === 'function') rlAny._writeToOutput = original;
      resolve(answer.trim());
    });
    muted = true;
  });
}

/**
 * Persist the chosen provider so the session works now AND on the next run:
 *   - provider + baseURL + model → `~/.codebuddy/user-settings.json`
 *     (loadBaseURL/loadModel read it; the provider strategy is picked from baseURL).
 *   - an entered API key → encrypted credential store (never plaintext in settings),
 *     plus `process.env[envVar]` so the current process resolves immediately.
 *   - ollama → default `OLLAMA_HOST` so auto-detection picks it up.
 * Persistence errors propagate so the wizard cannot report a false success.
 */
export async function persistProviderSelection(
  guide: OnboardingProviderGuide,
  model: string,
  apiKey: string
): Promise<void> {
  const typedKey = guide.authMode === 'api-key' && apiKey ? apiKey : undefined;
  const { saveProvider } = await import('../config/saved-key.js');
  saveProvider({
    provider: guide.id,
    defaultModel: model,
    model,
    models: [model],
    ...(guide.baseURL ? { baseURL: guide.baseURL } : {}),
  }, typedKey);
  if (typedKey && guide.envVar) process.env[guide.envVar] = typedKey;

  if (guide.id === 'ollama' && !process.env.OLLAMA_HOST) {
    process.env.OLLAMA_HOST = getOllamaBaseUrl();
  }
}

export const PROJECT_FOLDER_QUESTION = 'Which project folder should Code Buddy use?';

export function resolveOnboardingProjectDir(answer: string, cwd: string = process.cwd()): string {
  const raw = answer.trim() || cwd;
  return isAbsolute(raw) ? resolve(raw) : resolve(cwd, raw);
}

export function applyOnboardingProjectConfig(projectDir: string, result: OnboardingResult): void {
  writeConfig(join(projectDir, '.codebuddy'), result);
}

export function writeConfig(configDir: string, result: OnboardingResult): void {
  mkdirSync(configDir, { recursive: true });
  const authMode = result.authMode ?? getProviderGuide(result.provider).authMode;
  const recommendedNextCommands =
    result.recommendedNextCommands ?? buildRecommendedNextCommands(result);
  const configPath = join(configDir, 'config.json');
  const previous: unknown = existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')) : {};
  if (!previous || typeof previous !== 'object' || Array.isArray(previous)) {
    throw new Error('Existing project config must be a JSON object; it was not overwritten.');
  }
  const config: Record<string, unknown> = {
    ...previous,
    provider: result.provider,
    model: result.model,
    authMode,
    ttsEnabled: result.ttsEnabled,
    onboarding: {
      version: 1,
      phases: ONBOARDING_PHASES.map((phase) => phase.id),
      recommendedNextCommands,
    },
  };
  if (result.ttsProvider) {
    config.ttsProvider = result.ttsProvider;
  }
  if (!result.ttsEnabled) delete config.ttsProvider;
  writeJsonAtomicSync(configPath, config);
}

export function getProviderGuide(provider: string): OnboardingProviderGuide {
  return (
    PROVIDER_GUIDES.find((guide) => guide.id === provider)
    ?? PROVIDER_GUIDES.find((guide) => guide.id === 'chatgpt')
    ?? {
      id: 'chatgpt',
      label: 'ChatGPT subscription (OAuth)',
      authMode: 'oauth',
      envVar: '',
      defaultModel: onboardingModels.chatgpt,
      baseURL: findRuntimeProvider('chatgpt')?.defaultBaseURL,
      setupCommand: 'buddy login',
      verifyCommand: 'buddy whoami',
      help: 'Use ChatGPT OAuth.',
    }
  );
}

export function buildRecommendedNextCommands(result: Pick<OnboardingResult, 'provider' | 'model' | 'apiKey'>): string[] {
  const guide = getProviderGuide(result.provider);
  const commands: string[] = [];

  if (guide.authMode === 'oauth') {
    commands.push(guide.setupCommand ?? 'buddy login');
    commands.push(guide.verifyCommand);
  } else if (guide.authMode === 'api-key' && guide.envVar && !result.apiKey) {
    commands.push(`export ${guide.envVar}=<your_api_key>`);
    commands.push(guide.verifyCommand);
  } else if (guide.authMode === 'local') {
    if (guide.setupCommand) commands.push(guide.setupCommand);
    commands.push(guide.verifyCommand);
  } else {
    commands.push(guide.verifyCommand);
  }

  if (guide.id === 'chatgpt' || guide.id === 'ollama') {
    commands.push('buddy try');
  } else {
    commands.push(`buddy --model ${result.model} -p "Summarize this repo in 5 bullets and name the main entry point."`);
  }
  commands.push('buddy --continue');
  commands.push('buddy --init');
  return Array.from(new Set(commands));
}

export function renderOnboardingRoadmap(result?: Pick<OnboardingResult, 'provider' | 'model' | 'apiKey'>): string {
  const nextCommands = result ? buildRecommendedNextCommands(result) : [];
  const lines: string[] = [
    '  Setup steps:',
    ...ONBOARDING_PHASES.filter(phase => !result || (phase.id !== 'install' && phase.id !== 'provider')).map((phase, index) =>
      `    ${index + 1}. ${phase.title} — ${phase.codeBuddyAction}`
    ),
  ];
  if (nextCommands.length) {
    lines.push('', '  Recommended next commands:');
    nextCommands.forEach((command) => lines.push(`    ${command}`));
  }
  return lines.join('\n');
}

/**
 * Capture an API key and verify it against the provider's `/models` endpoint
 * before we persist it (Hermes parity: a bad key is rejected here, not saved to
 * silently break the first chat). Up to 3 attempts. On a connectivity error
 * (not an auth rejection) the last-entered key can be kept and verified later,
 * so a transient network blip doesn't discard an otherwise-good key.
 */
async function captureAndValidateKey(
  rl: readline.Interface,
  guide: OnboardingProviderGuide,
  config?: ProviderOnboardingConfig
): Promise<{ apiKey: string; verified: boolean; models?: string[] }> {
  const maxAttempts = 3;
  let lastKey = '';
  let lastErrorWasAuth = true;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const key = await askSecret(rl, `Enter your ${guide.envVar} (or press Enter to set it later)`);
    if (!key) break;
    lastKey = key;
    if (!config) {
      // No known validation endpoint — accept as entered, can't probe.
      return { apiKey: key, verified: false };
    }
    console.log('  Validating…');
    const result = await validateProviderKey(config, key);
    if (result.valid) {
      console.log(`  ✓ Key verified — ${guide.label} reachable.`);
      return { apiKey: key, verified: true, ...(result.models ? { models: result.models } : {}) };
    }
    lastErrorWasAuth = (result.error ?? '').toLowerCase().includes('invalid api key');
    const left = maxAttempts - attempt;
    console.log(`  ✗ ${result.error}`);
    if (left > 0) {
      console.log(`  Try again (${left} attempt${left === 1 ? '' : 's'} left), or press Enter to skip.`);
    }
  }
  // Exhausted/skipped. If the failure was connectivity (not a rejected key),
  // offer to keep the entered key and verify on the next run.
  if (lastKey && !lastErrorWasAuth) {
    const keep = (await ask(rl, 'Could not reach the provider. Save this key anyway and verify later? (y/N)', 'n'))
      .toLowerCase();
    if (keep === 'y' || keep === 'yes') {
      return { apiKey: lastKey, verified: false };
    }
  }
  return { apiKey: '', verified: false };
}

/**
 * Pick a model. When the provider handed us a real model list (from the
 * validation probe), choose from it; otherwise fall back to free-text entry.
 */
async function selectModel(
  rl: readline.Interface,
  guide: OnboardingProviderGuide,
  availableModels?: string[],
  details?: OllamaModelCandidate[],
): Promise<string> {
  const models = (availableModels ?? []).filter((name) => {
    if (!name) return false;
    const purpose = guide.id === 'ollama'
      ? localModelPurpose(details?.find(model => model.name === name) ?? { name })
      : null;
    if (purpose) console.log(`  ${name} — ${purpose}; not a chat model.`);
    return !purpose;
  });
  if (models.length === 0) {
    return ask(rl, 'Which model do you want to use?', guide.defaultModel);
  }
  const CUSTOM = '✏️  Enter a custom model id…';
  if (guide.id === 'ollama') {
    // Recommended order (tool calls, fits memory, largest first) instead of
    // Ollama's most-recently-modified order; see local-model-ranking.ts.
    const candidates = models.map((name) => details?.find((model) => model.name === name) ?? { name });
    const { ranked, choices, modelForChoice } = buildLocalModelChoices(candidates, availableMemoryBytes());
    const pickedLabel = await askChoice(rl, 'Which model do you want to use?', [...choices, CUSTOM], 0);
    if (pickedLabel === CUSTOM) {
      return ask(rl, 'Enter the model id', ranked[0]?.name ?? guide.defaultModel);
    }
    const pickedModel = modelForChoice(pickedLabel) ?? pickedLabel;
    const note = localModelChoiceNote(pickedModel, ranked);
    if (note) console.log(`\n${note}`);
    return pickedModel;
  }
  const MAX_SHOWN = 30;
  const shown = models.slice(0, MAX_SHOWN);
  if (models.length > MAX_SHOWN) {
    console.log(
      `\n  (${models.length} models available; showing the first ${MAX_SHOWN} — pick "custom" to type any id.)`
    );
  }
  const choices = [...shown, CUSTOM];
  const defaultIdx = shown.indexOf(guide.defaultModel) >= 0 ? shown.indexOf(guide.defaultModel) : 0;
  const picked = await askChoice(rl, 'Which model do you want to use?', choices, defaultIdx);
  if (picked === CUSTOM) {
    return ask(rl, 'Enter the model id', guide.defaultModel);
  }
  return picked;
}

/**
 * A light "what's enabled now / add later" capability snapshot for the closing
 * summary — the Hermes-style reassurance that the agent is ready, derived from
 * env vars actually present. Kept deliberately minimal (getting-started scope).
 */
export function renderCapabilitiesFooter(): string {
  const has = (vars: string[]): boolean => vars.some((v) => Boolean(process.env[v]));
  const webSearch = has(['BRAVE_API_KEY', 'EXA_API_KEY', 'PERPLEXITY_API_KEY', 'TAVILY_API_KEY']);
  const tts = has(['ELEVENLABS_API_KEY'])
    ? '    ✓ Text-to-speech (ElevenLabs key detected; Pocket TTS / Piper as local fallback)'
    : '    ○ Text-to-speech — Pocket TTS (`buddy speak --engine pocket`), Piper, or ELEVENLABS_API_KEY';
  return [
    '  Capabilities:',
    '    ✓ Code tools — file edit, shell, search',
    tts,
    webSearch
      ? '    ✓ Web search'
      : '    ○ Web search — add BRAVE_API_KEY or EXA_API_KEY to enable',
  ].join('\n');
}

/** Reorder the provider menu so detected/available options come first, with the
 *  recommended free path at index 0. Availability annotations are appended to
 *  the label so the newcomer sees "(detected)" without extra prose. */
export function orderGuidesByDetection(snapshot: EnvironmentSnapshot): OnboardingProviderGuide[] {
  const availableIds = new Set(snapshot.capabilities.filter((c) => c.available).map((c) => c.id));
  const recommendedId = snapshot.recommended?.id;
  const annotate = (g: OnboardingProviderGuide): OnboardingProviderGuide =>
    availableIds.has(g.id) ? { ...g, label: `${g.label} — detected ✓` } : g;
  const scored = PROVIDER_GUIDES.map(annotate);
  return scored.sort((a, b) => {
    const rank = (g: OnboardingProviderGuide): number => {
      if (g.id === recommendedId) return 0;
      if (availableIds.has(g.id)) return 1;
      return 2;
    };
    return rank(a) - rank(b);
  });
}

/** Pull an Ollama model, streaming progress to the console. Resolves to the
 *  model name on success, or null on failure (never throws). */
async function pullOllamaModel(model: string): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      console.log(`\n  Pulling ${model} with Ollama (this can take a few minutes)…\n`);
      checkAutomaticNetwork('Ollama model download');
      const child = spawn('ollama', ['pull', model], { stdio: 'inherit' });
      child.on('error', () => resolve(null));
      child.on('close', (code) => resolve(code === 0 ? model : null));
    } catch {
      resolve(null);
    }
  });
}

/**
 * Offer to start the newcomer on the best detected $0 path with a single "yes"
 * — no provider menu, no key to paste. Returns a completed OnboardingResult when
 * the fast path was taken, or null to fall through to the full manual wizard.
 *
 * Priority (mirrors detectEnvironment): a live local Ollama/LM Studio with a
 * model → a signed-in ChatGPT/xAI subscription. When Ollama is running but has
 * no model, we offer to pull a small coding model so the free path still works.
 */
async function runQuickStart(
  rl: readline.Interface,
  snapshot: EnvironmentSnapshot,
  projectDir: string,
): Promise<OnboardingResult | null> {
  const free = snapshot.recommendedFree;
  const ollama = snapshot.capabilities.find((c) => c.id === 'ollama');

  // Case A: a ready free path exists — offer it directly.
  if (free && PROVIDER_GUIDES.some((guide) => guide.id === free.id)) {
    const answer = (
      await ask(rl, `Start now on ${free.label} — free, no API key needed? (Y/n)`, 'y')
    ).toLowerCase();
    if (answer === 'y' || answer === 'yes' || answer === '') {
      const guide = getProviderGuide(free.id);

      if (free.id === 'ollama' || free.id === 'lmstudio') {
        const model = await selectModel(rl, guide, free.models, free.modelDetails);
        await persistProviderSelection({ ...guide, baseURL: free.baseURL ?? guide.baseURL }, model, '');
        return finishQuickStart(free.id, model, free.baseURL, projectDir);
      }

      // OAuth path (chatgpt / xai) — already signed in, just persist the choice.
      const model = guide.defaultModel;
      await persistProviderSelection(guide, model, '');
      return finishQuickStart(free.id, model, guide.baseURL, projectDir);
    }
    return null; // user declined the fast path → full menu
  }

  // Case B: Ollama is running but empty — offer to pull a model, then use it.
  if (ollama?.available && !(ollama.models?.length)) {
    const DEFAULT_PULL = onboardingModels.ollama;
    const answer = (
      await ask(
        rl,
        `Ollama is running but has no model. Pull ${DEFAULT_PULL} now (free, ~5 GB, can call tools)? (Y/n)`,
        'y'
      )
    ).toLowerCase();
    if (answer === 'y' || answer === 'yes' || answer === '') {
      const pulled = await pullOllamaModel(DEFAULT_PULL);
      if (pulled) {
        const guide = getProviderGuide('ollama');
        await persistProviderSelection({ ...guide, baseURL: ollama.baseURL ?? guide.baseURL }, pulled, '');
        return finishQuickStart('ollama', pulled, ollama.baseURL, projectDir);
      }
      console.log('  ⚠️ Pull did not complete — falling back to the full setup menu.');
    }
  }

  // Case C: no free path and Ollama not running — if it is not even installed,
  // offer a no-sudo install (default No); the full menu follows either way.
  if (!free && ollama && !ollama.available) {
    const { offerOllamaInstall, runInherited } = await import('./ollama-install.js');
    await offerOllamaInstall((prompt, defaultValue) => ask(rl, prompt, defaultValue), {
      ...(onboardingModels.ollama ? { suggestedModel: onboardingModels.ollama } : {}),
      // The installer owns the terminal while it runs (its own prompts included).
      run: async (command, args) => {
        rl.pause();
        try {
          return await runInherited(command, args);
        } finally {
          rl.resume();
        }
      },
    });
  }

  return null;
}

/** Persist config.json + build the OnboardingResult for a fast-path selection. */
function finishQuickStart(
  provider: string,
  model: string,
  baseURL: string | undefined,
  projectDir: string,
): OnboardingResult {
  const guide = getProviderGuide(provider);
  const result: OnboardingResult = {
    provider,
    apiKey: '',
    model,
    ttsEnabled: false,
    authMode: guide.authMode,
    recommendedNextCommands: buildRecommendedNextCommands({ provider, apiKey: '', model }),
  };
  applyOnboardingProjectConfig(projectDir, result);
  console.log('');
  console.log('  ✅ You\'re set — no environment variable needed.');
  console.log('');
  console.log(`  Provider:  ${provider}${baseURL ? ` (${baseURL})` : ''}`);
  console.log(`  Model:     ${model}`);
  console.log('');
  return result;
}

/** Offer to run the isolated coding demo right after setup — ending the
 *  wizard on proof (a green test), not prose. */
export async function offerOnboardingDemo(rl: readline.Interface, result: OnboardingResult): Promise<void> {
  if (!['chatgpt', 'ollama', 'lmstudio'].includes(result.provider)) {
    console.log('  Verify this provider with the first-chat command below.');
    return;
  }
  const answer = (await ask(rl, 'Run the coding demo now to confirm it works? Duration depends on the model and hardware. (Y/n)', 'y')).toLowerCase();
  if (answer === 'y' || answer === 'yes' || answer === '') {
    try {
      const { runTryDemo } = await import('../commands/try.js');
      rl.pause();
      const { getSettingsManager } = await import('../utils/settings-manager.js');
      const code = await runTryDemo({
        verbose: false,
        resolveProvider: async () => ({
          kind: result.provider === 'chatgpt' ? 'chatgpt' : 'ollama',
          label: `${result.provider} (${result.model})`,
          apiKey: result.provider === 'chatgpt' ? 'oauth-chatgpt' : 'local',
          baseURL: result.provider === 'chatgpt'
            ? 'https://chatgpt.com/backend-api/codex'
            : getSettingsManager().getSavedBaseURL()!, // A local runtime has one.
          model: result.model,
        }),
      });
      if (code !== 0) {
        process.exitCode = code;
        console.log('  Setup saved, but the demo failed. First chat is not verified.');
      } else {
        console.log('\n  Start chatting:  buddy        (run it in your project folder)\n');
      }
    } catch {
      process.exitCode = 1;
      console.log('\n  The demo failed. First chat is not verified.\n');
    } finally {
      rl.resume();
    }
  } else {
    console.log('\n  Start chatting:  buddy        (or check it first with  buddy try)\n');
  }
}

/**
 * ChatGPT sign-in step of the wizard. Same path as `buddy login`: the shared
 * prerequisite check runs first (no display / no TTY refuses at once instead of
 * waiting five minutes) and the manual URL is printed if the browser cannot open.
 */
export async function signInWithChatGpt(
  rl: Pick<readline.Interface, 'pause' | 'resume'>,
  setupCommand: string,
): Promise<boolean> {
  try {
    const { loginChatGptWithBrowser } = await import('../commands/login-chatgpt.js');
    rl.pause();
    const auth = await loginChatGptWithBrowser({
      stdout: (message) => console.log(`  ${message}`),
      warn: (message) => console.log(`  ⚠️ ${message}`),
    });
    rl.resume();
    console.log(`\n  ✅ Signed in${auth.email ? ` as ${auth.email}` : ''}.`);
    return true;
  } catch (err) {
    try { rl.resume(); } catch { /* ignore */ }
    console.log(`\n  ⚠️ Sign-in didn't complete (${err instanceof Error ? err.message : String(err)}).`);
    console.log(`  Finish later with: ${setupCommand}`);
    return false;
  }
}

export async function runOnboarding(): Promise<OnboardingResult | null> {
  if (!isInteractiveTerminal(process.stdin, process.stdout)) {
    console.error(NON_INTERACTIVE_ONBOARDING_MESSAGE);
    return null;
  }

  // 0. Detect what's already usable BEFORE opening readline — the probes are
  //    async (~1.5s), and holding an open readline across them can race a
  //    piped/non-interactive stdin to EOF. Detection needs no input anyway.
  const snapshot = await detectEnvironment();

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  try {
    console.log('');
    console.log('  ╔══════════════════════════════════════╗');
    console.log('  ║     Welcome to Code Buddy Setup!     ║');
    console.log('  ╚══════════════════════════════════════╝');
    console.log('');
    console.log('  This wizard will help you configure Code Buddy.');
    console.log('');
    console.log(renderDetectionSummary(snapshot));
    console.log('');

    const folderAnswer = await ask(rl, PROJECT_FOLDER_QUESTION, process.cwd());
    const projectDir = resolveOnboardingProjectDir(folderAnswer);
    console.log(`  Project folder: ${projectDir}`);
    console.log('');

    const quick = await runQuickStart(rl, snapshot, projectDir);
    if (quick) {
      console.log(renderCapabilitiesFooter());
      console.log('');
      await offerOnboardingDemo(rl, quick);
      return quick;
    }

    // 1. Provider selection — detected/free options float to the top, and the
    //    default lands on the recommended free path when there is one.
    providerSetup: while (true) {
      const orderedGuides = orderGuidesByDetection(snapshot);
      const provider = await askChoice(
        rl,
        'Which AI provider do you want to use?',
        orderedGuides.map((guide) => `${guide.id} — ${guide.label}`),
        0
      );
      const selectedGuide = orderedGuides.find(guide => `${guide.id} — ${guide.label}` === provider)!;
      const providerId = selectedGuide.id;
      const detected = snapshot.capabilities.find((capability) => capability.id === providerId);
      const guide = selectedGuide.authMode === 'local' && detected?.baseURL
        ? { ...selectedGuide, baseURL: detected.baseURL }
        : selectedGuide;
      const defaultValidation = getValidationConfigForGuide(providerId);
      const validationConfig = guide.authMode === 'local' && guide.baseURL && defaultValidation
        ? { ...defaultValidation, baseUrl: guide.baseURL.replace(/\/v1\/?$/, '') }
        : defaultValidation;

      // 2. Authentication — captured AND verified inline so you leave the wizard
      //    ready to chat. A rejected key never gets persisted; a successful probe
      //    also hands us the provider's real model list for step 3.
      const envVar = guide.envVar;
      let apiKey = '';
      let oauthDone = false;
      let verified = false;
      let availableModels: string[] | undefined;
      if (guide.authMode === 'oauth') {
        const doNow = (await ask(rl, 'Sign in with your ChatGPT account now? (Y/n)', 'y')).toLowerCase();
        if (doNow === 'y' || doNow === 'yes') {
          const signedIn = await signInWithChatGpt(rl, guide.setupCommand ?? 'buddy login');
          if (signedIn) {
            oauthDone = true;
            verified = true;
          }
        } else {
          console.log(`  No problem — run \`${guide.setupCommand ?? 'buddy login'}\` when you're ready.`);
        }
      } else if (guide.authMode === 'api-key' && envVar) {
        console.log(`\n  ${guide.help}`);
        const captured = await captureAndValidateKey(rl, guide, validationConfig);
        apiKey = captured.apiKey;
        verified = captured.verified;
        availableModels = captured.models;
      } else if (guide.authMode === 'local' && validationConfig) {
        // Local providers: probe connectivity and list installed models. This is
        // the real round-trip for the free path (no key required).
        console.log(`\n  Checking ${guide.label}…`);
        while (!verified) {
          const probe = await validateProviderKey(validationConfig, '');
          if (probe.valid && probe.models?.length) {
            verified = true;
            availableModels = probe.models;
            process.stdout.write(`  ✓ ${guide.id} is running (${probe.models.length} model(s) available).\n`);
            break;
          }
          process.stdout.write(probe.valid
            ? `  No installed models found on ${guide.id}. ${guide.help}\n`
            : `  Could not reach ${guide.id} at ${guide.baseURL}: ${probe.error}\n`);
          const recovery = await askChoice(rl, 'No settings have been saved. What next?', [
            'Retry connection', 'Choose another provider', 'Cancel setup',
          ], 0);
          if (recovery === 'Choose another provider') continue providerSetup;
          if (recovery === 'Cancel setup') throw new OnboardingCancelled('Setup cancelled.');
        }
      } else {
        console.log(`\n  ${guide.help}`);
      }

      // 3. Model selection — from the real list when the probe gave us one.
      const model = await selectModel(rl, guide, availableModels);

      // 4. TTS setup
      const ttsAnswer = await ask(rl, 'Enable text-to-speech? (y/n)', 'n');
      const ttsEnabled = ttsAnswer.toLowerCase() === 'y' || ttsAnswer.toLowerCase() === 'yes';
      let ttsProvider: string | undefined;
      if (ttsEnabled) {
        ttsProvider = await askChoice(rl, 'Which TTS provider?', TTS_PROVIDERS, 0);
      }

      // 5. Persist credentials + provider so the session works now and next run.
      await persistProviderSelection(guide, model, apiKey);

      const result: OnboardingResult = {
        provider: providerId,
        apiKey,
        model,
        ttsEnabled,
        authMode: guide.authMode,
        recommendedNextCommands: buildRecommendedNextCommands({ provider: providerId, apiKey, model }),
        ...(ttsProvider ? { ttsProvider } : {}),
      };

      {
        const { getTTSManager } = await import('../input/text-to-speech.js');
        getTTSManager().updateConfig({
          enabled: ttsEnabled,
          autoSpeak: ttsEnabled,
          ...(ttsProvider ? { provider: ttsProvider as 'piper' | 'espeak' | 'say' | 'audioreader' } : {}),
        });
      }

      // 6. Write project config into the folder the user chose
      applyOnboardingProjectConfig(projectDir, result);

      // 7. Summary
      const ready = verified;
      console.log('');
      console.log(`  ${ready ? 'Setup complete — you\'re ready to go!' : 'Setup saved.'}`);
      console.log('');
      console.log(`  Provider:  ${providerId}`);
      console.log(`  Auth:      ${guide.authMode}${oauthDone ? ' (signed in)' : guide.authMode === 'api-key' && apiKey ? ' (key saved)' : ''}`);
      console.log(`  Model:     ${model}`);
      if (ttsEnabled && ttsProvider) {
        console.log(`  TTS:       ${ttsProvider}`);
      }
      if (verified) {
        const modelNote = availableModels?.includes(model) ? `, model ${model} available` : '';
        console.log('');
        console.log(`  ✓ Verified — ${providerId} reachable${modelNote}.`);
      }
      console.log('');
      console.log(renderCapabilitiesFooter());
      if (guide.authMode === 'oauth' && !oauthDone) {
        console.log('');
        console.log(`  Next: run \`${guide.setupCommand ?? 'buddy login'}\` to finish signing in.`);
      } else if (guide.authMode === 'api-key' && !apiKey && envVar) {
        console.log('');
        console.log(`  Next: set ${envVar} in your environment (or re-run \`buddy onboard\`).`);
      } else if (guide.authMode === 'local') {
        console.log('');
        console.log(`  Next: make sure your local server is running (${guide.setupCommand ?? guide.verifyCommand}).`);
      }
      console.log('');
      console.log(renderOnboardingRoadmap(result));
      console.log('');

      // Close with a real, runnable test so the wizard ends on proof, not prose.
      if (ready) {
        await offerOnboardingDemo(rl, result);
      }

      return result;
    }
  } catch (error) {
    if (!(error instanceof OnboardingCancelled)) throw error;
    console.log('\n  Setup cancelled.');
    return null;
  } finally {
    rl.close();
  }
}
