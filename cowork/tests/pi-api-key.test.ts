import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resolvePiApiKey } from '../src/main/claude/pi-api-key';

const { loadCoreModule, getChatGptAuth } = vi.hoisted(() => ({ loadCoreModule: vi.fn(), getChatGptAuth: vi.fn() }));
vi.mock('../src/main/utils/core-loader', () => ({ loadCoreModule }));

beforeEach(() => { loadCoreModule.mockResolvedValue({ getChatGptAuth }); });

describe('pi subscription auth', () => {
  it('resolves the ChatGPT sentinel using the core lifecycle', async () => {
    getChatGptAuth.mockResolvedValue({ access_token: 'qa-synthetic-token' });
    await expect(resolvePiApiKey({ provider: 'chatgpt', apiKey: 'oauth-chatgpt' })).resolves.toBe('qa-synthetic-token');
    expect(loadCoreModule).toHaveBeenCalledWith('providers/codex-oauth.js');
    expect(getChatGptAuth).toHaveBeenCalledTimes(1);
  });

  it.each([null, { getChatGptAuth: async () => null }])('reports unavailable auth without sending the sentinel (%j)', async (core) => {
    loadCoreModule.mockResolvedValue(core);
    await expect(resolvePiApiKey({ provider: 'chatgpt', apiKey: 'oauth-chatgpt' })).rejects.toThrow('[AUTH_ERROR]');
  });

  it('keeps explicit tokens and other providers away from the OAuth store', async () => {
    await expect(resolvePiApiKey({ provider: 'chatgpt', apiKey: ' qa-token ' })).resolves.toBe('qa-token');
    await expect(resolvePiApiKey({ provider: 'openai', apiKey: 'sk-qa' })).resolves.toBe('sk-qa');
    await expect(resolvePiApiKey({ provider: 'ollama', apiKey: '' })).resolves.toBeUndefined();
    expect(loadCoreModule).not.toHaveBeenCalled();
  });
});
