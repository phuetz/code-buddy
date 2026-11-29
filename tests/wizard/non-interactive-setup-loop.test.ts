import { describe, expect, it } from 'vitest';
import { LOGIN_NEEDS_BROWSER_MESSAGE } from '../../src/commands/login-prerequisites.js';
import { NON_INTERACTIVE_ONBOARDING_MESSAGE } from '../../src/wizard/onboarding.js';

// First Linux client (2026-11-09): from a pipe, `buddy onboard` sent the user to
// `buddy login`, and `buddy login` sent them back to `buddy onboard` — a loop with no
// way to configure the local Ollama that was already running.
describe('non-interactive setup guidance', () => {
  it('onboarding offers a path that works without a terminal', () => {
    expect(NON_INTERACTIVE_ONBOARDING_MESSAGE).toContain('buddy doctor --fix');
    expect(NON_INTERACTIVE_ONBOARDING_MESSAGE).toMatch(/API_KEY/);
    // `buddy login` is still listed, but flagged as needing a desktop and a browser.
    expect(NON_INTERACTIVE_ONBOARDING_MESSAGE).toMatch(/buddy login.*browser/);
  });

  it('login does not send a headless user back to the interactive onboarding alone', () => {
    expect(LOGIN_NEEDS_BROWSER_MESSAGE).toContain('buddy doctor --fix');
  });

  // Review of 2026-11-09: login also refuses an SSH terminal without a display, where
  // `buddy onboard` does work (it only needs a TTY). Both paths must stay named.
  it('login names the terminal path and the no-terminal path', () => {
    expect(LOGIN_NEEDS_BROWSER_MESSAGE).toMatch(/buddy onboard`[^\n]*terminal/);
    expect(LOGIN_NEEDS_BROWSER_MESSAGE).toMatch(/buddy doctor --fix`[^\n]*without a terminal/);
  });
});
