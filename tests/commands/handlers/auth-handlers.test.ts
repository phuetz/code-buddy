/**
 * Phase d.23 — tests for /login, /logout, /whoami slash command handlers.
 * The handlers wrap codex-oauth — we mock the module and assert the
 * dispatch + the rendered output for each branch.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';

const oauthMock = vi.hoisted(() => ({
  loginInteractive: vi.fn(),
  clearCodexCredentials: vi.fn(),
  getChatGptAuth: vi.fn(),
  hasCodexCredentials: vi.fn(),
  getCodexAuthFilePath: vi.fn(() => '/tmp/codex-auth.json'),
  getLastChatGptRefreshFailure: vi.fn(() => null),
  describeChatGptRefreshFailure: vi.fn(() => 'OpenAI refused the refresh token (HTTP 401) (refresh_token_reused): it was already used, expired or revoked. Run `buddy login` again.'),
}));

const modelMock = vi.hoisted(() => ({
  CHATGPT_OAUTH_DEFAULT_MODEL: 'gpt-5.6-sol',
  CHATGPT_OAUTH_SAFE_FALLBACK_MODEL: 'gpt-5.5',
  discoverChatGptModels: vi.fn(async () => ({ models: [], fetchedAt: 1 })),
  selectChatGptOAuthModel: vi.fn(() => 'gpt-5.6-sol'),
}));

const browserLoginMock = vi.hoisted(() => ({ loginChatGptWithBrowser: vi.fn() }));

const xaiMock = vi.hoisted(() => ({
  beginLogin: vi.fn(),
  completeLogin: vi.fn(),
  clearXaiCredentials: vi.fn(),
  hasXaiCredentials: vi.fn(),
  getXaiAuthFilePath: vi.fn(() => '/absent/xai-auth.json'),
  getValidXaiAccessToken: vi.fn(),
  XAI_OAUTH_BASE_URL: 'https://api.x.ai/v1',
}));

const openMock = vi.hoisted(() => vi.fn(async () => undefined));

vi.mock('../../../src/providers/codex-oauth.js', () => oauthMock);
vi.mock('../../../src/commands/login-chatgpt.js', () => browserLoginMock);
vi.mock('../../../src/providers/chatgpt-models.js', () => modelMock);
vi.mock('../../../src/providers/xai-oauth.js', () => xaiMock);
vi.mock('open', () => ({ default: openMock }));

import {
  handleLogin,
  handleLogout,
  handleWhoami,
} from '../../../src/commands/handlers/auth-handlers.js';
import { isXaiLoginProvider, XAI_LOGIN_PROVIDER_NAMES } from '../../../src/commands/login-xai.js';

afterEach(() => {
  vi.clearAllMocks();
});

describe('xAI login provider names', () => {
  it('lists the subscription aliases once', () => {
    expect([...XAI_LOGIN_PROVIDER_NAMES]).toEqual(['xai', 'grok', 'xai-oauth']);
    expect(isXaiLoginProvider('XAI')).toBe(true);
    expect(isXaiLoginProvider('gemini')).toBe(false);
  });
});

describe('handleLogin', () => {
  it('rejects unknown providers', async () => {
    const result = await handleLogin(['gemini-x']);
    expect(result.handled).toBe(true);
    expect(result.entry?.content).toMatch(/Unknown provider/);
    expect(browserLoginMock.loginChatGptWithBrowser).not.toHaveBeenCalled();
  });

  it('runs the OAuth flow and shows email + plan on success', async () => {
    browserLoginMock.loginChatGptWithBrowser.mockResolvedValueOnce({
      access_token: 'tok',
      email: 'user@example.com',
      plan_type: 'plus',
      account_id: 'acct_1',
      is_fedramp: false,
    });

    const result = await handleLogin(['chatgpt']);
    expect(result.entry?.content).toContain('✅ Authenticated successfully');
    expect(result.entry?.content).toContain('user@example.com');
    expect(result.entry?.content).toContain('plus');
    expect(result.entry?.content).toContain('gpt-5.6-sol');
    expect(result.entry?.content).not.toContain('acct_1');
    expect(browserLoginMock.loginChatGptWithBrowser).toHaveBeenCalledTimes(1);
    expect(oauthMock.loginInteractive).not.toHaveBeenCalled();
  });

  it('reports the error message on flow failure', async () => {
    browserLoginMock.loginChatGptWithBrowser.mockRejectedValueOnce(new Error('Login timed out after 5 minutes'));
    const result = await handleLogin([]);
    expect(result.entry?.content).toContain('❌ Login failed');
    expect(result.entry?.content).toContain('timed out');
  });

  it('treats no-arg /login as chatgpt (default provider)', async () => {
    browserLoginMock.loginChatGptWithBrowser.mockResolvedValueOnce({
      access_token: 't',
      email: undefined,
      plan_type: undefined,
      account_id: undefined,
      is_fedramp: false,
    });
    await handleLogin([]);
    expect(browserLoginMock.loginChatGptWithBrowser).toHaveBeenCalledTimes(1);
  });

  it('shows the shared prerequisite message and announces no browser when login is refused', async () => {
    browserLoginMock.loginChatGptWithBrowser.mockRejectedValueOnce(
      new Error('ChatGPT login needs an interactive terminal and a browser.'),
    );
    const result = await handleLogin(['chatgpt']);
    expect(result.failed).toBe(true);
    expect(result.entry?.content).toContain('needs an interactive terminal and a browser');
    expect(result.entry?.content).not.toMatch(/Opening your browser/);
    expect(oauthMock.loginInteractive).not.toHaveBeenCalled();
  });

  it('starts the same xAI subscription login as buddy login xai', async () => {
    xaiMock.beginLogin.mockResolvedValueOnce({
      authorizeUrl: 'https://auth.x.ai/oauth/authorize?fixture=1',
      redirectUri: 'http://127.0.0.1:56121/callback',
    });
    const result = await handleLogin(['xai']);
    expect(result.handled).toBe(true);
    expect(result.failed).not.toBe(true);
    expect(result.entry?.content).not.toMatch(/Unknown provider/);
    expect(result.entry?.content).not.toMatch(/API key/);
    expect(result.entry?.content).toContain('https://auth.x.ai/oauth/authorize?fixture=1');
    expect(xaiMock.beginLogin).toHaveBeenCalledTimes(1);
    expect(browserLoginMock.loginChatGptWithBrowser).not.toHaveBeenCalled();
  });

  it('finishes /login xai with the code through the shared completeLogin', async () => {
    xaiMock.completeLogin.mockResolvedValueOnce({
      access_token: 'fixture-access-token',
      email: 'grok-user@example.com',
    });
    xaiMock.getValidXaiAccessToken.mockResolvedValueOnce(null);
    const result = await handleLogin(['xai', 'fixture-code']);
    expect(xaiMock.completeLogin).toHaveBeenCalledWith('fixture-code');
    expect(result.entry?.content).toContain('Authenticated with xAI');
    expect(result.entry?.content).toContain('grok-user@example.com');
    expect(result.entry?.content).not.toContain('fixture-access-token');
  });

  it('keeps the manual URL and browser warnings the shared login prints', async () => {
    browserLoginMock.loginChatGptWithBrowser.mockImplementationOnce(
      async (out: { stdout: (m: string) => void; warn: (m: string) => void }) => {
        out.stdout('https://example.invalid/oauth-test');
        out.warn('Could not open the browser automatically.');
        return { access_token: 't', is_fedramp: false };
      },
    );
    const result = await handleLogin(['chatgpt']);
    expect(result.entry?.content).toContain('https://example.invalid/oauth-test');
    expect(result.entry?.content).toContain('Could not open the browser automatically.');
  });
});

describe('handleLogout', () => {
  it('clears a malformed xAI auth file even when no token can be loaded', async () => {
    const file = path.join(os.homedir(), '.codebuddy', 'xai-auth.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'fixture-not-json');
    xaiMock.getXaiAuthFilePath.mockReturnValue(file);
    xaiMock.hasXaiCredentials.mockReturnValueOnce(false);
    try {
      const result = await handleLogout(['xai']);
      expect(xaiMock.clearXaiCredentials).toHaveBeenCalledTimes(1);
      expect(result.entry?.content).toContain('xAI credentials cleared');
    } finally {
      fs.rmSync(file, { force: true });
      xaiMock.getXaiAuthFilePath.mockReturnValue('/absent/xai-auth.json');
      xaiMock.hasXaiCredentials.mockReset();
    }
  });

  it('says already-logged-out when no credentials on disk', async () => {
    oauthMock.hasCodexCredentials.mockReturnValueOnce(false);
    const result = await handleLogout(['chatgpt']);
    expect(result.entry?.content).toContain('already logged out');
    expect(oauthMock.clearCodexCredentials).not.toHaveBeenCalled();
  });

  it('clears credentials when present and confirms', async () => {
    oauthMock.hasCodexCredentials.mockReturnValueOnce(true);
    const result = await handleLogout(['chatgpt']);
    expect(oauthMock.clearCodexCredentials).toHaveBeenCalledTimes(1);
    expect(result.entry?.content).toContain('✅ ChatGPT credentials cleared');
  });

  it('clears xAI credentials through the same helpers as buddy logout xai', async () => {
    xaiMock.hasXaiCredentials.mockReturnValueOnce(true);
    const result = await handleLogout(['xai']);
    expect(xaiMock.clearXaiCredentials).toHaveBeenCalledTimes(1);
    expect(oauthMock.clearCodexCredentials).not.toHaveBeenCalled();
    expect(result.entry?.content).toContain('xAI credentials cleared');
    expect(result.entry?.content).not.toMatch(/Unknown provider/);
  });
});

describe('handleWhoami', () => {
  it('says not connected when no credentials', async () => {
    oauthMock.hasCodexCredentials.mockReturnValueOnce(false);
    const result = await handleWhoami();
    expect(result.entry?.content).toContain('not connected');
  });

  it('shows email + plan when authenticated', async () => {
    oauthMock.hasCodexCredentials.mockReturnValueOnce(true);
    oauthMock.getChatGptAuth.mockResolvedValueOnce({
      access_token: 't',
      email: 'user@example.com',
      plan_type: 'plus',
      account_id: 'acct_1',
      is_fedramp: true,
    });
    const result = await handleWhoami();
    expect(result.entry?.content).toContain('connected');
    expect(result.entry?.content).toContain('user@example.com');
    expect(result.entry?.content).toContain('plus');
    expect(result.entry?.content).toContain('FedRAMP');
  });

  it('warns when credential file is unreadable', async () => {
    oauthMock.hasCodexCredentials.mockReturnValueOnce(true);
    oauthMock.getChatGptAuth.mockResolvedValueOnce(null);
    const result = await handleWhoami();
    expect(result.entry?.content).toMatch(/unreadable/);
  });

  it('names the real refresh failure instead of claiming the file is unreadable', async () => {
    oauthMock.hasCodexCredentials.mockReturnValueOnce(true);
    oauthMock.getChatGptAuth.mockResolvedValueOnce(null);
    oauthMock.getLastChatGptRefreshFailure.mockReturnValueOnce({
      kind: 'http', status: 401, code: 'refresh_token_reused', transient: false, at: '2026-09-27T00:00:00.000Z',
    } as never);
    const result = await handleWhoami();
    expect(result.entry?.content).toContain('token refresh failed');
    expect(result.entry?.content).toContain('HTTP 401');
    expect(result.entry?.content).not.toMatch(/unreadable/);
  });

  it('shows xAI from the auth file even when ChatGPT is absent, without reading it', async () => {
    const file = path.join(os.homedir(), '.codebuddy', 'xai-auth.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const sentinel = 'slash-xai-secret-sentinel';
    fs.writeFileSync(file, `not-json ${sentinel}`, { mode: 0o000 });
    xaiMock.getXaiAuthFilePath.mockReturnValue(file);
    oauthMock.hasCodexCredentials.mockReturnValueOnce(false);
    try {
      const result = await handleWhoami();
      expect(result.entry?.content).toContain('xAI: connected');
      expect(result.entry?.content).not.toContain(sentinel);
      expect(xaiMock.hasXaiCredentials).not.toHaveBeenCalled();
    } finally {
      fs.chmodSync(file, 0o600);
      fs.rmSync(file, { force: true });
    }
  });

  it('keeps the xAI line when the ChatGPT token refresh failed', async () => {
    const file = path.join(os.homedir(), '.codebuddy', 'xai-auth.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, 'present', { mode: 0o000 });
    xaiMock.getXaiAuthFilePath.mockReturnValue(file);
    oauthMock.hasCodexCredentials.mockReturnValueOnce(true);
    oauthMock.getChatGptAuth.mockResolvedValueOnce(null);
    oauthMock.getLastChatGptRefreshFailure.mockReturnValueOnce({
      kind: 'http', status: 401, code: 'refresh_token_reused', transient: false, at: '2026-09-27T00:00:00.000Z',
    } as never);
    try {
      const result = await handleWhoami();
      expect(result.entry?.content).toContain('token refresh failed');
      expect(result.entry?.content).toContain('xAI: connected');
    } finally {
      fs.chmodSync(file, 0o600);
      fs.rmSync(file, { force: true });
    }
  });
});
