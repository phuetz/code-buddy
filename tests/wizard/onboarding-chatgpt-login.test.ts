import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  browserLogin: vi.fn(),
  rawLogin: vi.fn(),
}));

vi.mock('../../src/commands/login-chatgpt.js', () => ({ loginChatGptWithBrowser: mocks.browserLogin }));
vi.mock('../../src/providers/codex-oauth.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/providers/codex-oauth.js')>(),
  loginInteractive: mocks.rawLogin,
}));

import { signInWithChatGpt } from '../../src/wizard/onboarding.js';

const rl = { pause: vi.fn(), resume: vi.fn() };
let logs: string[];

beforeEach(() => {
  vi.clearAllMocks();
  logs = [];
  vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { logs.push(args.join(' ')); });
});
afterEach(() => vi.restoreAllMocks());

describe('buddy onboard ChatGPT sign-in', () => {
  it('goes through the shared browser login, never the raw OAuth flow', async () => {
    mocks.browserLogin.mockResolvedValue({ access_token: 't', email: 'user@example.invalid' });
    await expect(signInWithChatGpt(rl, 'buddy login')).resolves.toBe(true);
    expect(mocks.browserLogin).toHaveBeenCalledTimes(1);
    expect(mocks.rawLogin).not.toHaveBeenCalled();
    expect(logs.join('\n')).toContain('Signed in as user@example.invalid');
    expect(rl.pause).toHaveBeenCalled();
    expect(rl.resume).toHaveBeenCalled();
  });

  it('prints the manual URL the shared login emits', async () => {
    mocks.browserLogin.mockImplementation(async (out: { stdout: (m: string) => void }) => {
      out.stdout('https://example.invalid/oauth-test');
      return { access_token: 't' };
    });
    await signInWithChatGpt(rl, 'buddy login');
    expect(logs).toContain('  https://example.invalid/oauth-test');
  });

  it('reports the shared refusal and the follow-up command without hanging', async () => {
    mocks.browserLogin.mockRejectedValue(new Error('ChatGPT login needs an interactive terminal and a browser.'));
    await expect(signInWithChatGpt(rl, 'buddy login')).resolves.toBe(false);
    const text = logs.join('\n');
    expect(text).toContain('needs an interactive terminal and a browser');
    expect(text).toContain('Finish later with: buddy login');
    expect(rl.resume).toHaveBeenCalled();
  });
});
