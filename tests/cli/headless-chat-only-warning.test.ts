import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, it } from 'vitest';
import { formatChatOnlyHeadlessWarning } from '../../src/cli/headless-options.js';

// First Linux client (2026-11-09): `buddy -p` on qwen2.5:7b-instruct silently lost
// every tool (chat-only model), invented an answer and exited 0 with no warning.
describe('formatChatOnlyHeadlessWarning', () => {
  it('warns for a chat-only model and names the way out', () => {
    const warning = formatChatOnlyHeadlessWarning('qwen2.5:7b-instruct', {});
    expect(warning).not.toBeNull();
    expect(warning).toContain('qwen2.5:7b-instruct');
    expect(warning).toContain('chat-only');
    expect(warning).toContain('GROK_FORCE_TOOLS=true');
  });

  it('stays silent for a tool-capable model', () => {
    expect(formatChatOnlyHeadlessWarning('qwen3:4b-instruct', {})).toBeNull();
  });

  it('stays silent when tools are forced or the model is unknown', () => {
    expect(formatChatOnlyHeadlessWarning('qwen2.5:7b-instruct', { GROK_FORCE_TOOLS: 'true' })).toBeNull();
    expect(formatChatOnlyHeadlessWarning(undefined, {})).toBeNull();
  });

  it('is written to stderr by the headless prompt path', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const source = fs.readFileSync(path.join(here, '..', '..', 'src', 'index.ts'), 'utf8');
    expect(source).toMatch(/formatChatOnlyHeadlessWarning\(agent\.getCurrentModel\(\), process\.env\)/);
    expect(source).toMatch(/process\.stderr\.write\(chatOnlyWarning \+ '\\n'\)/);
  });
});
