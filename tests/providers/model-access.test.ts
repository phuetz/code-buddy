import { describe, expect, it } from 'vitest';
import { resolveModelAccess, type ModelAccessRequest } from '../../src/providers/model-access.js';

const HOSTED = 'https://exemple.invalid/v1';
const LOCAL = 'http://127.0.0.1:8080/v1';
const OPENROUTER = 'https://openrouter.ai/api/v1';
const access = (request: ModelAccessRequest) => resolveModelAccess({ env: {}, ...request });
const found = { provider: 'grok', apiKey: 'grok', baseURL: 'https://api.x.ai/v1' };

describe('resolveModelAccess', () => {
  it('takes the first key that belongs to the address, in the documented order', () => {
    const everything: ModelAccessRequest = {
      model: 'm', flags: { apiKey: 'donnee', baseURL: LOCAL }, named: { provider: 'openai', baseURL: LOCAL }, found,
      saved: { apiKey: 'enregistree', keyBaseURL: LOCAL }, env: { OPENAI_API_KEY: 'ecrite', VLLM_API_KEY: 'service', VLLM_BASE_URL: LOCAL },
    };
    const order: Array<[string, ModelAccessRequest]> = [
      ['donnee', everything],
      ['ecrite', { ...everything, flags: { baseURL: LOCAL } }],
      ['service', { ...everything, flags: { baseURL: LOCAL }, named: {} }],
      ['enregistree', { ...everything, flags: { baseURL: LOCAL }, named: {}, env: {} }],
      ['local', { ...everything, flags: { baseURL: LOCAL }, named: {}, env: {}, saved: { apiKey: 'enregistree', keyBaseURL: HOSTED } }],
    ];
    for (const [key, request] of order) expect(access(request)).toMatchObject({ apiKey: key, baseURL: LOCAL, model: 'm' });
    // No chosen model: the placeholder would only bring an error of the server.
    expect(access({ flags: { baseURL: LOCAL }, found })).toMatchObject({ source: 'none', refusal: expect.stringContaining(LOCAL) });
  });

  it('without an address, keeps what is found on the machine with its own address', () => {
    expect(access({ found, saved: { apiKey: 'x', baseURL: HOSTED, keyBaseURL: HOSTED } })).toMatchObject({ apiKey: 'grok', baseURL: found.baseURL, source: 'service' });
    expect(access({ saved: { apiKey: 'x', baseURL: HOSTED, keyBaseURL: HOSTED } })).toMatchObject({ apiKey: 'x', baseURL: HOSTED, source: 'saved' });
    // The saved address changed since: the key stays behind, and the message says so.
    const moved = access({ saved: { apiKey: 'x', baseURL: HOSTED, keyBaseURL: found.baseURL } });
    expect(moved).toMatchObject({ source: 'none', baseURL: HOSTED, refusal: expect.stringContaining(HOSTED) });
    expect(moved.apiKey).toBeUndefined();
    // A variable of the environment is an address too, never a new home for a saved key.
    expect(access({ saved: { apiKey: 'x', baseURL: HOSTED, keyBaseURL: HOSTED }, env: { GROK_BASE_URL: 'https://autre.invalid/v1' } }).apiKey).toBeUndefined();
  });

  it('recognizes any service of the catalog by its address', () => {
    const env = { GROK_API_KEY: 'grok', OPENROUTER_API_KEY: 'or', NVIDIA_API_KEY: 'nv' };
    expect(access({ named: { baseURL: OPENROUTER }, found, env })).toMatchObject({ apiKey: 'or', provider: 'openrouter' });
    expect(access({ flags: { baseURL: 'https://integrate.api.nvidia.com/v1/' }, found, env }).apiKey).toBe('nv');
    expect(access({ flags: { baseURL: 'https://openrouter.ai.exemple.invalid/api/v1' }, found, env }).apiKey).toBeUndefined();
  });

  it('a provider written by the user never turns into another one', () => {
    const env = { OPENAI_API_KEY: 'ecrite', GROK_API_KEY: 'grok' };
    expect(access({ named: { provider: 'openai' }, found, env })).toMatchObject({ apiKey: 'ecrite', baseURL: 'https://api.openai.com/v1' });
    for (const provider of ['mistral', 'inconnu', 'claude-cli', 'chatgpt']) {
      const refused = access({ model: 'm', named: { provider, baseURL: HOSTED }, found, env });
      expect(refused.apiKey, provider).toBeUndefined();
      expect(refused.refusal, provider).toContain(provider);
    }
    expect(access({ named: { provider: 'inconnu' }, found, env })).toMatchObject({ source: 'none', refusal: expect.stringContaining('inconnu') });
    // --base-url elsewhere: the key of the written provider does not follow.
    expect(access({ model: 'm', named: { provider: 'openai', baseURL: HOSTED }, flags: { baseURL: LOCAL }, found, env }).apiKey).toBe('local');
  });

  it('says which addresses need no key, and what to do for the others', () => {
    const { refusal = '' } = access({ model: 'm', flags: { baseURL: 'http://modeles.exemple.invalid:8000/v1' } });
    for (const part of ['http://modeles.exemple.invalid:8000/v1', 'private IP', '.local', '-k local', '`provider`']) expect(refusal).toContain(part);
  });

  it('a named subscription or a saved key works at its own address only', () => {
    const chatgpt = 'https://chatgpt.com/backend-api/codex';
    const xai = { provider: 'grok', apiKey: 'jeton-xai', baseURL: 'https://api.x.ai/v1' };
    const openai = { provider: 'openai', apiKey: 'cle-openai', baseURL: 'https://api.openai.com/v1' };
    const cases: Array<[ModelAccessRequest, string]> = [
      [{ named: { provider: 'chatgpt' }, found: { provider: 'chatgpt', apiKey: 'oauth-chatgpt', baseURL: chatgpt } }, 'oauth-chatgpt'],
      [{ named: { provider: 'xai' }, found: xai }, 'jeton-xai'],
      [{ named: { provider: 'grok' }, found: openai, login: xai }, 'jeton-xai'],
      [{ named: { provider: 'openrouter' }, found: openai, saved: { apiKey: 'cle-enregistree', keyBaseURL: OPENROUTER } }, 'cle-enregistree'],
      [{ named: { provider: 'claude-cli' }, found: openai }, 'claude-cli'],
    ];
    for (const [request, apiKey] of cases) {
      const { provider } = request.named!;
      const own = access(request);
      expect(own.refusal, provider).toBeUndefined();
      expect(own.apiKey, provider).toBe(apiKey);
      const elsewhere = access({ ...request, model: 'm', named: { provider, baseURL: HOSTED } });
      expect(elsewhere.apiKey, provider).toBeUndefined();
      const isSubscription = provider === 'chatgpt' || provider === 'claude-cli';
      expect(elsewhere.refusal?.includes('-k'), provider).toBe(!isSubscription);
    }
    expect(access({ named: { provider: 'chatgpt' }, found: openai }).refusal).toContain('buddy login');
  });
});
