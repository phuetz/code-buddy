import open from 'open';
import { canAttemptInteractiveLogin, LOGIN_NEEDS_BROWSER_MESSAGE } from './login-prerequisites.js';
import { loginInteractive, type ChatGptAuth } from '../providers/codex-oauth.js';

interface LoginOutput {
  stdout: (message: string) => unknown;
  warn: (message: string) => unknown;
}

/** Keep the callback alive so a failed browser launch can be completed manually. */
export async function loginChatGptWithBrowser(output: LoginOutput): Promise<ChatGptAuth> {
  if (!canAttemptInteractiveLogin()) {
    throw new Error(LOGIN_NEEDS_BROWSER_MESSAGE);
  }
  return loginInteractive(async (url) => {
    // Announced only here: after the prerequisite check, once the URL exists.
    output.stdout('Opening your browser for ChatGPT sign-in ...');
    output.stdout('Sign in with your ChatGPT account, then return to this terminal.');
    output.stdout('If the browser does not open, copy this entire URL into your browser:');
    output.stdout(url);
    output.stdout('Keep this terminal open until sign-in completes.\n');
    try {
      await open(url);
    } catch {
      output.warn('Could not open the browser automatically. Open the URL above manually; login is still waiting.');
    }
  });
}
