import { vi } from 'vitest';
import { getDirectRuntimeProviderCatalog } from '../../src/providers/provider-catalog.js';

export const DIRECT_PROVIDER_API_KEY_ENV_NAMES = [
  ...new Set(getDirectRuntimeProviderCatalog().flatMap((entry) => entry.apiKeyEnvKeys)),
];

/** Neutralize inherited provider credentials; call vi.unstubAllEnvs() after each test. */
export function stubAllProviderApiKeys(value: string | undefined = undefined): void {
  for (const name of DIRECT_PROVIDER_API_KEY_ENV_NAMES) vi.stubEnv(name, value);
}
