import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  canLogin: vi.fn(),
  login: vi.fn(),
  open: vi.fn(),
}));

vi.mock('../../src/commands/login-prerequisites.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/commands/login-prerequisites.js')>(),
  canAttemptInteractiveLogin: mocks.canLogin,
}));
vi.mock('../../src/providers/codex-oauth.js', () => ({ loginInteractive: mocks.login }));
vi.mock('open', () => ({ default: mocks.open }));

import { loginChatGptWithBrowser } from '../../src/commands/login-chatgpt.js';
import { LOGIN_NEEDS_BROWSER_MESSAGE } from '../../src/commands/login-prerequisites.js';

beforeEach(() => {
  vi.resetAllMocks();
  mocks.canLogin.mockReturnValue(true);
  mocks.login.mockImplementation(async (openUrl: (url: string) => Promise<void>) => {
    await openUrl('https://example.invalid/oauth-test');
    return { access_token: 'test-only' };
  });
});

describe('shared ChatGPT CLI login', () => {
  it('refuses missing prerequisites with the common message before starting OAuth', async () => {
    mocks.canLogin.mockReturnValue(false);
    const output = { stdout: vi.fn(), warn: vi.fn() };
    await expect(loginChatGptWithBrowser(output)).rejects.toThrow(LOGIN_NEEDS_BROWSER_MESSAGE);
    expect(mocks.login).not.toHaveBeenCalled();
    expect(mocks.open).not.toHaveBeenCalled();
  });

  it('prints the manual URL and keeps waiting if the browser cannot launch', async () => {
    mocks.open.mockRejectedValue(new Error('no browser executable'));
    const output = { stdout: vi.fn(), warn: vi.fn() };
    await expect(loginChatGptWithBrowser(output)).resolves.toEqual({ access_token: 'test-only' });
    expect(output.stdout).toHaveBeenCalledWith('https://example.invalid/oauth-test');
    expect(output.warn).toHaveBeenCalledWith(expect.stringContaining('Open the URL above manually'));
  });

  it('announces the browser sign-in only once the prerequisites passed', async () => {
    const output = { stdout: vi.fn(), warn: vi.fn() };
    await loginChatGptWithBrowser(output);
    expect(output.stdout.mock.calls[0]?.[0]).toMatch(/Opening your browser/);
  });

  it('prints nothing at all when the prerequisites fail', async () => {
    mocks.canLogin.mockReturnValue(false);
    const output = { stdout: vi.fn(), warn: vi.fn() };
    await expect(loginChatGptWithBrowser(output)).rejects.toThrow();
    expect(output.stdout).not.toHaveBeenCalled();
    expect(output.warn).not.toHaveBeenCalled();
  });
});
