import type { CodeBuddyMessage } from '../../codebuddy/client.js';
import { buildStableDynamicSplit, type StableDynamicSplit } from '../../optimization/cache-breakpoints.js';

/** Called on the canonical transcript, before preparing the provider copy. */
export function prepareAnthropicSystem(
  messages: CodeBuddyMessage[],
  rebuilt: string | StableDynamicSplit | null,
): CodeBuddyMessage[] {
  const first = messages[0];
  const source = rebuilt ?? (first?.role === 'system' && !first.anthropic_stable ? first.content : null);
  if (!source) return [];
  const split = typeof source === 'string'
    ? buildStableDynamicSplit(source)
    : Array.isArray(source)
      ? buildStableDynamicSplit(source.map(part => part.text).join('\n\n'))
      : source;
  const updates: CodeBuddyMessage[] = [];
  if (first?.role !== 'system') {
    messages.unshift({ role: 'system', content: split.stablePrefix, anthropic_stable: true });
  } else if (!first.anthropic_stable) {
    first.content = split.stablePrefix;
    first.anthropic_stable = true;
  } else if (split.stablePrefix && first.content !== split.stablePrefix) {
    // Explicit configuration/instruction changes apply prospectively, never by
    // editing the instructions that preceded an already signed assistant turn.
    updates.push({ role: 'system', content: `<updated_system_instructions>\n${split.stablePrefix}\n</updated_system_instructions>` });
  }
  if (split.dynamicSuffix) updates.push({ role: 'system', content: split.dynamicSuffix });
  return updates;
}

/** Reuse the native split, but never migrate a resumed compatible transcript
 * by rewriting a system message that already preceded an assistant turn. */
export function prepareCompatibleSystem(
  messages: CodeBuddyMessage[],
  rebuilt: string | StableDynamicSplit | null,
): CodeBuddyMessage[] {
  const first = messages[0];
  if (first?.role === 'system' && !first.anthropic_stable && messages.some(m => m.role === 'assistant')) {
    if (!rebuilt) return [];
    const content = typeof rebuilt === 'string'
      ? rebuilt : [rebuilt.stablePrefix, rebuilt.dynamicSuffix].filter(Boolean).join('\n\n');
    return [{ role: 'system', content }];
  }
  return prepareAnthropicSystem(messages, rebuilt);
}
