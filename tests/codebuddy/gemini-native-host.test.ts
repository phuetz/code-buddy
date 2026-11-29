import { describe, expect, it } from 'vitest';

import {
  CodeBuddyClient,
  GEMINI_NATIVE_API_HOSTNAME,
  isGeminiNativeBaseUrl,
} from '../../src/codebuddy/client.js';

const options = { enableFallbacks: false };

describe('Gemini host predicate', () => {
  it('exports the official hostname and rejects strings that are not URLs', () => {
    expect(GEMINI_NATIVE_API_HOSTNAME).toBe('generativelanguage.googleapis.com');
    expect(isGeminiNativeBaseUrl('https://GenerativeLanguage.googleapis.com/v1beta')).toBe(true);
    expect(isGeminiNativeBaseUrl('not a url')).toBe(false);
    expect(isGeminiNativeBaseUrl('https://evil.example/generativelanguage.googleapis.com')).toBe(false);
  });

  it('keeps the official Gemini hostname', () => {
    const client = new CodeBuddyClient(
      'test-gemini-key',
      'gemini-2.5-flash',
      'https://generativelanguage.googleapis.com/v1beta',
      options,
    );
    expect(client.isGemini()).toBe(true);
    expect(client.getProviderName()).toBe('Gemini');
  });

  it('rejects a path that only contains the Gemini hostname', () => {
    const client = new CodeBuddyClient(
      'test-gemini-key',
      'gemini-2.5-flash',
      'https://evil.example/generativelanguage.googleapis.com',
      options,
    );
    expect(client.isGemini()).toBe(false);
    expect(client.getProviderName()).not.toBe('Gemini');
  });

  it('rejects a lookalike hostname', () => {
    const client = new CodeBuddyClient(
      'test-gemini-key',
      'gemini-2.5-flash',
      'https://generativelanguage.googleapis.com.evil.example/v1beta',
      options,
    );
    expect(client.isGemini()).toBe(false);
    expect(client.getProviderName()).not.toBe('Gemini');
  });
});
