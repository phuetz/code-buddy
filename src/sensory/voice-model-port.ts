/**
 * Voice-model resolver registered by `voice-loop.ts`.
 * `respond-decider.ts` calls it without importing the voice loop, which would
 * close a module cycle. Production registers the resolver when the voice loop
 * loads, before any chime-in judge runs.
 */

export interface RegisteredVoiceModelRoute {
  apiKey: string;
  model: string;
  baseURL?: string;
}

type VoiceModelResolver = (heard: string) => Promise<RegisteredVoiceModelRoute>;

let resolver: VoiceModelResolver | undefined;

export function registerVoiceModelResolver(fn: VoiceModelResolver): void {
  resolver = fn;
}

export async function resolveRegisteredVoiceModel(heard: string): Promise<RegisteredVoiceModelRoute> {
  if (!resolver) {
    throw new Error('voice model resolver is not registered');
  }
  return resolver(heard);
}
