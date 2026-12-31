/** Cowork offers the real list of the provider, asked with the key of that address only. */
import { describe, expect, it, vi } from 'vitest';
import { listLiveModels } from '../src/main/config/live-models';
import { isSameAddress } from '../src/shared/same-address';

const NEW = 'nouveau-modele-9-soleil';
const core = () => {
  const refreshModelChoices = vi.fn(async (route: { model: string }) => ({ models: [route.model, NEW] }));
  return { refreshModelChoices, load: async () => ({ refreshModelChoices }) };
};

describe('listLiveModels', () => {
  it('returns what the provider serves, new models included', async () => {
    const { refreshModelChoices, load } = core();
    const models = await listLiveModels({ provider: 'openai', apiKey: 'cle' }, { model: 'gpt-5.6-sol' }, load);
    expect(models.map((model) => model.id)).toEqual(['gpt-5.6-sol', NEW]);
    expect(models[0]?.name).toContain('GPT-5.6 Sol');
    expect(refreshModelChoices).toHaveBeenCalledWith({ apiKey: 'cle', model: 'gpt-5.6-sol', baseURL: 'https://api.openai.com/v1', provider: 'openai' });
  });

  it('uses the saved key only at the address it was saved for', async () => {
    const saved = { apiKey: 'cle-enregistree', baseUrl: 'https://api.openai.com/v1/' };
    const same = core();
    await listLiveModels({ provider: 'openai' }, saved, same.load);
    expect(same.refreshModelChoices).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'cle-enregistree' }));
    const other = core();
    expect(await listLiveModels({ provider: 'mistral' }, saved, other.load)).toEqual([]);
    expect(other.refreshModelChoices).not.toHaveBeenCalled();
  });

  it('stays silent when the engine is missing or fails: the known list is shown', async () => {
    expect(await listLiveModels({ provider: 'openai', apiKey: 'cle' }, {}, async () => null)).toEqual([]);
    expect(await listLiveModels({ provider: 'openai', apiKey: 'cle' }, {}, async () => { throw new Error('absent'); })).toEqual([]);
  });

  it('compares addresses without their version', () => {
    expect(isSameAddress('https://generativelanguage.googleapis.com', 'https://generativelanguage.googleapis.com/v1beta')).toBe(true);
    expect(isSameAddress('http://localhost:1234/v1', 'http://127.0.0.1:1234')).toBe(true);
    expect(isSameAddress('https://a.invalid/v1', 'https://b.invalid/v1')).toBe(false);
    expect(isSameAddress('', '')).toBe(false);
  });
});
