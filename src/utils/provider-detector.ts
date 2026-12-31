/**
 * Provider auto-detection — extracted from src/index.ts (Phase d.25).
 *
 * Reads env vars + filesystem state to pick the active LLM provider for
 * a Code Buddy session. Pure function (no side effects beyond stat/read
 * on the OAuth file) so it's unit-testable.
 *
 * Priority order is defined in `src/providers/provider-catalog.ts`:
 *   0. CODEBUDDY_PROVIDER override (always wins when set + valid)
 *   1. ChatGPT OAuth credentials present in the selected Code Buddy profile
 *      → explicit "I logged in" act beats ambient env vars
 *   2. Local providers (Ollama / LM Studio / vLLM)
 *   3. Cloud providers in catalog priority order
 *   else null (no provider available)
 */

import { hasCodexProfileCredentials } from '../providers/codex-auth-file.js';
import {
  resolveProviderFromCatalog,
  type RuntimeProviderId,
  type ProviderApiMode,
  type ProviderAuthMode,
} from '../providers/provider-catalog.js';

export interface DetectedProvider {
  provider: RuntimeProviderId | 'unknown';
  apiKey: string;
  baseURL: string;
  defaultModel: string;
  apiMode?: ProviderApiMode;
  authMode?: ProviderAuthMode;
  source?: 'oauth' | 'environment' | 'override';
}

export function detectProviderFromEnv(env: Record<string, string | undefined> = process.env): DetectedProvider | null {
  return resolveProviderFromCatalog({
    env,
    hasChatGptOAuth: hasCodexProfileCredentials(),
  });
}
