/** Saving one credential never destroys the others. Fake values only. */
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getCodeBuddyPath } from '../../src/utils/codebuddy-home.js';
import { CredentialManager } from '../../src/security/credential-manager.js';

describe('credentials file', () => {
  let file: string;
  const open = () => {
    CredentialManager.resetInstance();
    return CredentialManager.getInstance();
  };
  const siblings = () => fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith('credentials.enc'));

  beforeEach(() => {
    for (const name of ['GROK_API_KEY', 'XAI_API_KEY', 'OPENAI_API_KEY']) vi.stubEnv(name, undefined);
    file = (open() as unknown as { credentialsPath: string }).credentialsPath;
    expect(file.startsWith(process.env.HOME!) || file.startsWith(getCodeBuddyPath())).toBe(true);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    for (const name of siblings()) fs.unlinkSync(path.join(path.dirname(file), name));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    CredentialManager.resetInstance();
  });

  it.each(['set', 'delete'])('keeps an undecryptable file aside before a %s', (action) => {
    fs.writeFileSync(file, 'bm90LWRlY3J5cHRhYmxl:AAAA:BBBB');
    const manager = open();
    if (action === 'set') manager.setCredential('apiKey', 'fake-new');
    else manager.deleteCredential('apiKey');
    const copies = siblings().filter((name) => name.includes('.corrupt.'));
    expect(copies.map((name) => fs.readFileSync(path.join(path.dirname(file), name), 'utf8'))).toEqual(['bm90LWRlY3J5cHRhYmxl:AAAA:BBBB']);
  });

  it('keeps a key added meanwhile by another process, without a copy', () => {
    const first = open();
    first.setCredential('apiKey', 'fake-a');
    const second = open();
    second.setCredential('openaiApiKey', 'fake-b');
    first.setCredential('apiKey', 'fake-c');
    const last = open();
    expect(last.getCredential('openaiApiKey')).toBe('fake-b');
    expect(last.getCredential('apiKey')).toBe('fake-c');
    expect(siblings()).toEqual(['credentials.enc']);
  });
});
