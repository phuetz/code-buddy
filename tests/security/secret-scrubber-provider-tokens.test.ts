import { describe, expect, it } from 'vitest';
import { scrubSecrets, scrubValue } from '../../src/security/secret-scrubber.js';

// Shapes only: built at run time so no token-like text is committed.
const body = (length: number, alphabet = 'a1B2') => alphabet.repeat(Math.ceil(length / alphabet.length)).slice(0, length);
const tokens: [string, string][] = [
  ['xai', `xai-${body(24)}`], ['huggingface', `hf_${body(24)}`], ['digitalocean', `dop_v1_${body(64, 'a1b2')}`],
  ['sendgrid', `SG.${body(22)}.${body(43)}`], ['npm', `npm_${body(36)}`], ['pypi', `pypi-${body(60)}`],
  ['twilio', `SK${body(32, 'a1b2')}`], ['vercel', `vcp_${body(24)}`], ['supabase', `sb_secret_${body(24)}`],
  ['azure', `AccountKey=${body(86)}==`],
];

describe('tokens the scanner knows are also removed from logs', () => {
  it.each(tokens)('%s', (_name, token) => {
    expect(scrubSecrets(`failed with ${token} in the line`)).not.toContain(token);
  });

  it('cleans an error without changing the original', () => {
    const token = `npm_${body(36)}`;
    const error = Object.assign(new TypeError(`bad ${token}`), { code: 'E1', detail: token });
    const cleaned = scrubValue({ error }) as { error: TypeError & { code: string; detail: string } };
    expect(JSON.stringify([cleaned.error.message, cleaned.error.stack, cleaned.error.detail])).not.toContain(token);
    expect(cleaned.error).toBeInstanceOf(Error);
    expect(cleaned.error.name).toBe('TypeError');
    expect(cleaned.error.code).toBe('E1');
    expect(error.message).toContain(token);
  });

  it('leaves a clean error and ordinary words untouched', () => {
    const error = new Error('plain');
    expect(scrubValue(error)).toBe(error);
    for (const text of ['ASK about npm_config_cache', 'SKU AC1234 is in stock', 'the hf_cache folder']) {
      expect(scrubSecrets(text)).toBe(text);
    }
  });
});
