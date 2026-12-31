import { probeKey, checkModelAddress } from '../../cowork/src/main/config/model-address';
import { expect, it, vi } from 'vitest';
import { createSessionAuthStorage } from '../../cowork/src/main/claude/shared-auth';
import { listLiveModels } from '../../cowork/src/main/config/live-models';

vi.mock('@mariozechner/pi-coding-agent', () => ({
  AuthStorage: { create: () => ({}), inMemory: () => ({}) }, ModelRegistry: class {},
}));
vi.mock('../../cowork/src/main/utils/core-loader', () => ({}));
vi.mock('../../cowork/src/main/utils/logger', () => ({ logWarn: vi.fn() }));

it('isolates runtime authentication between two Cowork sessions', () => {
  expect(createSessionAuthStorage()).not.toBe(createSessionAuthStorage());
});

it('does not ask a remote model service in local mode', async () => {
  vi.stubEnv('CODEBUDDY_LOCAL_ONLY', 'true');
  try {
    const load = vi.fn(async () => null);
    await listLiveModels({ provider: 'openai', apiKey: 'fixture', baseUrl: 'https://other.invalid' }, {}, load);
    expect(load).not.toHaveBeenCalled();
  } finally { vi.unstubAllEnvs(); }
});

it('passes only a key bound to the address into live model discovery', async () => {
  const request = { provider: 'openai' as const, baseUrl: 'https://other.invalid/v1' };
  const saved = { apiKey: 'saved', baseUrl: 'https://saved.invalid/v1' };
  const refreshModelChoices = vi.fn(async () => ({ models: ['spring'] }));
  const load = async () => ({ refreshModelChoices });
  expect(await listLiveModels(request, saved, load)).toEqual([]);
  expect(refreshModelChoices).not.toHaveBeenCalled();
  await listLiveModels({ ...request, apiKey: 'own' }, saved, load);
  expect(refreshModelChoices).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'own', baseURL: request.baseUrl }));
});

it('uses saved keys only at the saved service, including default addresses', () => {
  const saved = { provider: 'openai' as const, apiKey: 'fixture' };
  const changed = { provider: saved.provider, baseUrl: 'https://other.invalid' };
  expect(probeKey(changed, saved)).toBe('');
  expect(probeKey({ ...changed, apiKey: 'own' }, saved)).toBe('own');
  expect(probeKey({ provider: saved.provider }, saved)).toBe('fixture');
  expect(() => checkModelAddress(saved, changed.baseUrl)).toThrow(/different endpoint/);
});
