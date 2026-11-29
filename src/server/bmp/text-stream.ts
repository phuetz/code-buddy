import { sanitizeModelOutput, stripInvisibleChars } from '../../utils/output-sanitizer.js';
import type { CodeBuddyMessage } from '../../codebuddy/client.js';

/** A plain conversation never receives agent tools or the agent system prompt. */
export async function* streamBmpText(
  messages: CodeBuddyMessage[],
  signal: AbortSignal
): AsyncIterable<string> {
  const { resolveServerAgentConfig } = await import('../agent-adapter.js');
  const { CodeBuddyClient } = await import('../../codebuddy/client.js');
  const config = resolveServerAgentConfig();
  const client = new CodeBuddyClient(config.apiKey, config.model, config.baseURL);
  for await (const chunk of client.chatStream(messages, [], {
    signal,
    disableProviderFallback: true,
  })) {
    const text = chunk.choices[0]?.delta?.content;
    if (text) {
      const clean = stripInvisibleChars(sanitizeModelOutput(text));
      if (clean) yield clean;
    }
  }
}
