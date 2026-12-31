/**
 * `buddy -p "/home/me/app/main.py crashes, fix it"` never reached the model:
 * any prompt starting with '/' went to the slash-command parser, which
 * rejected 'home/me/app/main.py' as an invalid command name and failed the
 * run (exit 1, zero model request). A first word that is a path (it holds
 * another '/') is an ordinary prompt; unknown command NAMES keep failing.
 */
import { describe, expect, it } from 'vitest';
import { dispatchSlashPrompt } from '../../src/commands/headless-slash.js';

describe('headless prompt that starts with an absolute path', () => {
  it.each([
    '/home/me/app/main.py crashes, fix it',
    '/etc/hosts is this file ok?',
    '/tmp/build.log: what failed?',
  ])('sends %s to the model', async (prompt) => {
    expect(await dispatchSlashPrompt(prompt)).toBeNull();
  });

  it('still refuses an unknown command name', async () => {
    const res = await dispatchSlashPrompt('/this-command-does-not-exist-path-guard');
    expect(res?.handled).toBe(true);
    expect(res?.passToAI).toBeFalsy();
  });
});
