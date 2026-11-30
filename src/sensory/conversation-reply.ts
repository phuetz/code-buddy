/** A single empty completion must not lose a captured turn. No provider handoff or new turn. */
import type { CodeBuddyClient, CodeBuddyMessage } from '../codebuddy/client.js';
import { logger } from '../utils/logger.js';

export async function conversationReply(
  client: Pick<CodeBuddyClient, 'chat'>,
  messages: CodeBuddyMessage[],
  signal: AbortSignal,
): Promise<string> {
  let request = messages;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (signal.aborted) throw new Error('Conversation interrupted');
    const response = await client.chat(request, [], { maxTokens: 1024, disableProviderFallback: true, signal });
    const content = response.choices[0]?.message.content;
    if (typeof content === 'string' && content.trim()) return content;
    if (attempt === 0) {
      logger.warn('[conversation] empty model completion; one retry within the same deadline');
      const last = messages.at(-1);
      if (last?.role !== 'user' || typeof last.content !== 'string') break;
      request = [...messages.slice(0, -1), {
        ...last,
        content: `${last.content}\nTa réponse précédente était vide. Donne maintenant une réponse courte à cette question.`,
      }];
    }
  }
  throw new Error('Conversation model returned no text after one retry');
}
