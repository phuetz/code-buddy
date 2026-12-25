/**
 * What this launch says about the connection, in one place: the command line, the
 * profile, the configuration file, an alias of the model. `resolveModelAccess`
 * decides with it, for a session as for a one-shot command.
 */
import { getRequestedProfile } from '../cli/requested-profile.js';
import { readSavedKey } from '../config/saved-key.js';
import { resolveStartupModel } from '../config/model-catalogue.js';
import { getConfigManager } from '../config/toml-config.js';
import type { FoundConnection, ModelAccessRequest } from './model-access.js';
import { findRuntimeProvider } from './provider-catalog.js';
import { savedLocalAddress } from '../utils/configured-provider.js';

interface LaunchFlags {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
}

let flags: LaunchFlags = {};
let login: FoundConnection | undefined;

/** Called once before any command runs, with the options written before its name. */
export async function rememberLaunch(options: LaunchFlags): Promise<void> {
  flags = { apiKey: options.apiKey, baseUrl: options.baseUrl, model: options.model };
  login = await loginOf(namedProvider());
}

function namedProvider(): string | undefined {
  try {
    return launchConnection().named?.provider;
  } catch {
    return undefined; // An unreadable catalogue: the command itself says so.
  }
}

/** Address, provider and model written in the configuration file or the profile. */
export function configuredConnection(): { baseURL?: string; provider?: string; model?: string } {
  try {
    const manager = getConfigManager();
    const { baseURL } = manager.getConfig() as { baseURL?: string };
    return withLocalAddress({ ...(baseURL ? { baseURL } : {}), ...manager.getProfileConnection() });
  } catch {
    return {};
  }
}

/** A local runtime named without an address answers where it was saved. */
export function withLocalAddress<T extends { provider?: string; baseURL?: string }>(named: T): T {
  const baseURL = named.provider && !named.baseURL ? savedLocalAddress(named.provider) : undefined;
  return baseURL ? { ...named, baseURL } : named;
}

/** The xAI subscription, whose token is read (and renewed) only when it is asked for. */
export async function loginOf(provider: string | undefined): Promise<FoundConnection | undefined> {
  if (findRuntimeProvider(provider)?.id !== 'grok') return undefined;
  const { getValidXaiAccessToken, XAI_OAUTH_BASE_URL } = await import('./xai-oauth.js');
  const apiKey = await getValidXaiAccessToken();
  return apiKey ? { provider: 'grok', apiKey, baseURL: XAI_OAUTH_BASE_URL } : undefined;
}

/** For the commands that start no session. `model`: the one the command names itself. */
export function launchConnection(model = flags.model): Omit<ModelAccessRequest, 'found' | 'env'> {
  const written = configuredConnection();
  const profile = getRequestedProfile(process.argv);
  const choice = resolveStartupModel({
    argv: profile.kind === 'value' ? ['--profile', profile.name] : [],
    allowUserHome: true,
    env: { ...process.env, CODEBUDDY_MODEL: undefined, GROK_MODEL: undefined },
    ...(model ? { cli: model } : {}),
  });
  const isChosen = choice.source === 'cli' || choice.source === 'profile';
  const isAlias = isChosen && (choice.provider || choice.baseUrl);
  const chosenModel = (isChosen && choice.model) || written.model;
  return {
    ...(chosenModel ? { model: chosenModel } : {}),
    flags: { apiKey: flags.apiKey, baseURL: flags.baseUrl },
    named: isAlias ? withLocalAddress({ provider: choice.provider, baseURL: choice.baseUrl }) : written,
    ...(login ? { login } : {}),
    saved: readSavedKey(),
  };
}
