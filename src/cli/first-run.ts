/** Focused recovery UX for an interactive launch with no usable provider. */
import { fallbackData } from '../config/model-fallbacks.js';
import { getStartupProviderModels } from '../config/provider-model-data.js';

export const FIRST_RUN_LOGIN_PROMPT =
  '\nNo AI provider configured. Sign in with ChatGPT now (OAuth, no API key, $0 marginal cost with your plan)? [Y/n] ';

export const NO_PROVIDER_GUIDANCE = [
  '❌ No AI provider configured.',
  '   1. Recommended — ChatGPT OAuth (no API key, $0 marginal cost with your plan):',
  '      buddy login',
  '   2. Local & free — start Ollama and pull a model that can call tools:',
  `      ollama pull ${getStartupProviderModels().ollama.defaultModel}`,
  '      export OLLAMA_HOST=http://127.0.0.1:11434',
  '      export CODEBUDDY_PROVIDER=ollama',
  `      (${fallbackData.localGuidance.chatOnlyFamily} under 14B, including ${fallbackData.localGuidance.chatOnlyExample}, is chat-only: it cannot edit files.)`,
  '   3. More providers — run the full wizard or configure an API key:',
  '      buddy onboard',
  '      GROK_API_KEY / OPENAI_API_KEY / ANTHROPIC_API_KEY / GOOGLE_API_KEY',
  '   After option 1 or 2, run  buddy try  for the one-minute coding demo.',
  '   Check anytime:  buddy doctor   (add --fix to select a model already installed in a running Ollama).',
].join('\n');

/** Shown when the only stored login is an xAI grant the token endpoint refused. */
export const XAI_LOGIN_EXPIRED_NOTICE =
  'xAI connection expired. Run `buddy login xai` to sign in again.';

/**
 * Guidance when startup found no usable provider.
 * An expired xAI login is named first; the generic steps stay available after it.
 */
export function missingProviderGuidance(opts: { xaiLoginExpired?: boolean } = {}): string {
  if (!opts.xaiLoginExpired) return NO_PROVIDER_GUIDANCE;
  return `${XAI_LOGIN_EXPIRED_NOTICE}\n\n${NO_PROVIDER_GUIDANCE}`;
}

export function acceptsRecommendedLogin(answer: string): boolean {
  const normalized = answer.trim();
  return normalized === '' || /^y(?:es)?$/i.test(normalized);
}

export interface FirstRunLoginOptions<T> {
  interactive: boolean;
  ask: (question: string) => Promise<string>;
  login: () => Promise<void>;
  reloadProvider: () => Promise<T | null>;
  probeLocal?: () => Promise<boolean>;
  setupLocal?: () => Promise<void>;
  onLoginError?: (error: unknown) => void;
}

/**
 * Offer the shortest recommended setup path and return the freshly resolved
 * provider state. Declining or a failed OAuth flow leaves normal diagnostics
 * to the caller.
 */
export async function recoverFirstRunWithChatGpt<T>(
  options: FirstRunLoginOptions<T>,
): Promise<T | null> {
  if (!options.interactive) return null;
  if (options.setupLocal && await options.probeLocal?.()) {
    await options.setupLocal();
    return options.reloadProvider();
  }
  const answer = await options.ask(FIRST_RUN_LOGIN_PROMPT);
  if (!acceptsRecommendedLogin(answer)) return null;

  try {
    await options.login();
    return await options.reloadProvider();
  } catch (error) {
    options.onLoginError?.(error);
    return null;
  }
}

/** Prefer the already-installed local path when it is actually reachable. */
export function formatNoProviderGuidance(localAvailable: boolean): string {
  return localAvailable
    ? [
        'Run buddy doctor --fix to select an installed local model.',
        'Ollama is running with installed models, but no model is selected for Code Buddy.',
        'Then retry your command. Use buddy onboard to choose a model or another provider.',
      ].join('\n')
    : ['Run buddy onboard to configure an AI provider.', NO_PROVIDER_GUIDANCE].join('\n');
}
