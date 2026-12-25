import SERVICE_PREFIXES from './data/service-prefixes.json' with { type: 'json' };

/** The service whose keys start like this one, when a prefix says it. */
export function serviceOfKey(apiKey: string): string | undefined {
  return Object.entries(SERVICE_PREFIXES).find(([, prefixes]) => prefixes.some((prefix) => apiKey.startsWith(prefix)))?.[0];
}
