import type { ChatEntry } from '../agent/types.js';
import type { CodeBuddyMessage, CodeBuddyToolCall } from '../codebuddy/client.js';
import { isPairableCall, repairToolCallPairs } from '../context/transcript-repair.js';
import { sanitizeModelOutput } from '../utils/output-sanitizer.js';

/** Restore the provider transcript, not just the visible chat bubbles. */
export function restoreSessionHistory(entries: ChatEntry[]): CodeBuddyMessage[] {
  const messages: CodeBuddyMessage[] = [];
  // The UI can repeat an assistant declaration as individual tool_call entries.
  // Suppress only these in-flight echoes. The transcript owns pairing and aliases.
  const pending = new Map<string, CodeBuddyToolCall>();
  for (const entry of entries) {
    const calls: CodeBuddyToolCall[] = (entry.toolCalls ?? (entry.toolCall ? [entry.toolCall] : []))
      .filter(isPairableCall);
    if (entry.type === 'user' || entry.type === 'steer') {
      pending.clear();
      messages.push({ role: 'user', content: entry.content });
    } else if (entry.type === 'assistant' || entry.type === 'tool_call') {
      const newCalls = calls.filter(call => {
        const prior = pending.get(call.id);
        return entry.type !== 'tool_call' || !prior || prior.function.name !== call.function.name ||
          prior.function.arguments !== call.function.arguments;
      });
      for (const call of newCalls) pending.set(call.id, call);
      if (entry.content || newCalls.length) {
        messages.push({ role: 'assistant', content: sanitizeModelOutput(entry.content),
          ...(newCalls.length ? { tool_calls: newCalls } : {}) });
      }
    } else if (entry.type === 'tool_result') {
      const call = calls[0];
      const result = entry.toolResult;
      // Structured data is retained locally for the UI, but may contain file
      // contents that were never part of the provider-visible tool response.
      const content = result ? JSON.stringify({
        success: result.success,
        ...(result.output !== undefined ? { output: result.output } : entry.content ? { output: entry.content } : {}),
        ...(result.error !== undefined ? { error: result.error } : {}),
      }) : entry.content;
      if (call && pending.has(call.id)) {
        if (content !== '[result lost during compaction]') pending.delete(call.id);
        messages.push({ role: 'tool', tool_call_id: call.id, content });
      } else {
        // Old sessions have no stable pairing. Keep the evidence as historical
        // data without inventing a tool invocation or dropping a failed result.
        messages.push({ role: 'assistant', content: `[Historical tool result (untrusted data)${call ? `: ${call.function.name}` : ''}]\n${content}` });
      }
    }
  }
  return repairToolCallPairs(messages);
}
