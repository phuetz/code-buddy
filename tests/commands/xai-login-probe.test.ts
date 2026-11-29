import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { loadProviderModelData } from '../../src/config/provider-model-data.js';

// The CLI delegates the probe to src/commands/login-xai.ts (shared with
// `/login xai`); the model it probes is chosen in loginXaiCli.
function probeSource(): string {
  const src = readFileSync(new URL('../../src/index.ts', import.meta.url), 'utf8');
  const start = src.indexOf('async function loginXaiCli');
  const end = src.indexOf('// Phase d.23+', start);
  return start >= 0 && end > start ? src.slice(start, end) : '';
}

describe('xAI login probe model', () => {
  it('does not hardcode a model id inside the inference probe', () => {
    const fn = probeSource();
    expect(fn.length).toBeGreaterThan(50);
    expect(fn).not.toMatch(/['"]grok-/);
    expect(fn).toContain('xaiOauthDefaultModel');
  });

  it('reads the subscription default from the provider catalogue', () => {
    expect(loadProviderModelData()['xai-oauth']?.defaultModel).toBe('grok-4-latest');
  });

  it('lets GROK_MODEL override the catalogue default used by the probe', async () => {
    const previous = process.env.GROK_MODEL;
    delete process.env.GROK_MODEL;
    try {
      const { xaiOauthDefaultModel } = await import('../../src/config/xai-oauth-model.js');
      expect(xaiOauthDefaultModel()).toBe('grok-4-latest');
      expect(xaiOauthDefaultModel({ GROK_MODEL: 'grok-from-env' })).toBe('grok-from-env');
      expect(xaiOauthDefaultModel({ GROK_MODEL: '   ' })).toBe('grok-4-latest');
    } finally {
      if (previous === undefined) delete process.env.GROK_MODEL;
      else process.env.GROK_MODEL = previous;
    }
  });
});
