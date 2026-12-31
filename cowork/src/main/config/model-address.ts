import { pairedKey, isSameAddress } from '../../shared/same-address';
import { API_PROVIDER_PRESETS, type SharedProviderType } from '../../shared/api-model-presets';
import { checkRequestAddress } from '../../../../src/providers/model-egress';

interface Connection { provider?: SharedProviderType; baseUrl?: string; apiKey?: string }

function address(config: Connection): string | undefined {
  return config.baseUrl?.trim() || (config.provider && API_PROVIDER_PRESETS[config.provider]?.baseUrl);
}

export function checkModelAddress(config: Connection, actual = address(config)): void {
  checkRequestAddress(actual ?? '', config.provider);
  if (config.provider === 'chatgpt' && !isSameAddress(actual, API_PROVIDER_PRESETS.chatgpt.baseUrl)) {
    throw new Error('Unexpected subscription endpoint');
  }
  if (config.apiKey && !isSameAddress(actual, address(config))) {
    throw new Error('The saved key belongs to a different endpoint');
  }
}

export function probeKey(input: Connection, saved: Connection): string {
  checkModelAddress(input);
  if (input.apiKey !== undefined && !input.apiKey.trim()) return '';
  return pairedKey(address(input), { baseURL: address(saved), apiKey: saved.apiKey }, input.apiKey) || '';
}
