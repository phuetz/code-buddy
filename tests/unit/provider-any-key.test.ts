import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** These functions once took the first key of the machine, without its address or its model. */
const SOURCES = [
  'integrations/ide/server.ts',
  'integrations/mcp/mcp-server.ts',
  'integrations/json-rpc/server.ts',
  'interpreter/interpreter-service.ts',
  'interpreter/computer/skills.ts',
  'mcp/mcp-server.ts',
  'tools/ocr-tool.ts',
  'agent/prompt-suggestions.ts',
  'hooks/smart-hooks.ts',
  'hooks/advanced-hooks.ts',
  'agent/codebuddy-agent.ts',
];

describe('any configured provider is enough, with its own key, address and model', () => {
  it.each(SOURCES)('%s asks for the whole endpoint, never for a key alone', (file) => {
    const source = readFileSync(new URL(`../../src/${file}`, import.meta.url), 'utf8');
    expect(source).toContain('providers/auxiliary-llm.js');
    expect(source).not.toContain('resolveActiveProviderApiKey');
    expect(source).not.toMatch(/const apiKey = process\.env\.GROK_API_KEY/);
  });
});
