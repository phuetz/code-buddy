import { describe, expect, it } from 'vitest';
import { CodeBuddyClient } from '../../src/codebuddy/client.js';

const KEY = 'test-key';

function client(baseURL: string, apiKey = KEY): CodeBuddyClient {
  return new CodeBuddyClient(apiKey, 'probe-model', baseURL);
}

describe('provider base URL recognition', () => {
  it('keeps the official Gemini and ChatGPT endpoints', () => {
    expect(client('https://generativelanguage.googleapis.com/v1beta').isGemini()).toBe(true);
    expect(client('https://generativelanguage.googleapis.com').isGemini()).toBe(true);
    expect(client('https://chatgpt.com/backend-api/codex').getCurrentProvider()).toBe('chatgpt');
    expect(client('https://api.x.ai/v1').isGemini()).toBe(false);
    expect(client('https://api.x.ai/v1').getCurrentProvider()).not.toBe('chatgpt');
  });

  it('does not treat a URL as Gemini or ChatGPT because the vendor name appears in the path or host', () => {
    const geminiLookalikes = [
      'https://evil.example/generativelanguage.googleapis.com/v1beta',
      'https://generativelanguage.googleapis.com.evil.example/v1beta',
      'https://generativelanguage.googleapis.com/evil/v1beta',
      'http://generativelanguage.googleapis.com/v1beta',
      'https://generativelanguage.googleapis.com:8443/v1beta',
    ];
    for (const baseURL of geminiLookalikes) {
      expect(client(baseURL).isGemini(), baseURL).toBe(false);
      expect(client(baseURL).getProviderName(), baseURL).not.toBe('Gemini');
    }

    const chatgptLookalikes = [
      'https://evil.example/chatgpt.com/backend-api/codex',
      'https://notchatgpt.com/backend-api/codex',
      'https://chatgpt.com/evil/backend-api/codex',
      'http://chatgpt.com/backend-api/codex',
      'https://chatgpt.com:8443/backend-api/codex',
    ];
    for (const baseURL of chatgptLookalikes) {
      const created = client(baseURL);
      expect(created.getCurrentProvider(), baseURL).not.toBe('chatgpt');
      expect(created.isSubscriptionAuth(), baseURL).toBe(false);
      expect(created.getProviderName(), baseURL).not.toBe('ChatGPT (OAuth)');
    }
  });
});
