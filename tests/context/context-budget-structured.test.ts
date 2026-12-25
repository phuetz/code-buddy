import { expect, it } from 'vitest';
import type { CodeBuddyMessage } from '../../src/codebuddy/client.js';
import { ContextManagerV2 } from '../../src/context/context-manager-v2.js';
import { IMAGE_URL_TOKEN_ESTIMATE } from '../../src/context/token-counter.js';

it('attributes a structured text message to the user layer', () => {
  const cm = new ContextManagerV2();
  const messages: CodeBuddyMessage[] = [{
    role: 'user', content: [{ type: 'text', text: 'bonjour '.repeat(100) }],
  }];
  expect(cm.getContextBudgetBreakdown(messages)).toEqual({
    user_messages: { tokens: cm.countTokens(messages), chars: 800, percent: 100 },
  });
});

it('charges images and structured tool output to their own layers', () => {
  const cm = new ContextManagerV2();
  const messages: CodeBuddyMessage[] = [
    { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] },
    { role: 'tool', tool_call_id: 'a', content: [{ type: 'text', text: 'answer' }] },
  ];
  const layers = cm.getContextBudgetBreakdown(messages);
  expect(layers.user_messages?.tokens).toBeGreaterThanOrEqual(IMAGE_URL_TOKEN_ESTIMATE);
  expect(layers.tool_results).toMatchObject({ chars: 6 });
  expect(layers.tool_results!.tokens).toBeGreaterThan(0);
  expect(layers.user_messages!.tokens + layers.tool_results!.tokens).toBe(cm.countTokens(messages));
});
