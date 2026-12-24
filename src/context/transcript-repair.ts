/**
 * Transcript Repair — Post-compaction validation
 *
 * After compaction, validates that every tool_result has a corresponding
 * tool_call, and vice versa. LLM providers reject malformed transcripts
 * (e.g., orphaned tool results without their calling assistant message).
 *
 * Native Engine v2026.3.11 alignment.
 */

import type { CodeBuddyMessage } from '../codebuddy/client.js';
import { hasToolCalls } from '../codebuddy/message-guards.js';
import { groupStart, startsTurn } from './turn-boundary.js';

/**
 * A call is pairable only when it can be sent back to a provider: an object
 * with a non-empty id and a named function. A damaged saved session may hold
 * `null` entries or calls without `function`; those are dropped, never read.
 */
export function isPairableCall(tc: unknown): tc is { id: string; function: { name: string } } {
  if (!tc || typeof tc !== 'object') return false;
  const call = tc as { id?: unknown; function?: { name?: unknown } | null };
  return (
    typeof call.id === 'string' &&
    call.id.length > 0 &&
    !!call.function &&
    typeof call.function.name === 'string' && call.function.name.length > 0
  );
}

/**
 * Repair tool call/result pairing in a message transcript by CANONICAL
 * REBUILD: every tool result is re-emitted directly after the assistant
 * message that called it — the layout providers actually require.
 *
 * Handles corrupted transcripts (all observed after
 * compaction or provider hiccups):
 *  1. Orphaned tool results (tool_call_id with no surviving call) — removed.
 *  2. tool_calls that lost their result — report the loss as text, never as tool output.
 *  3. Id-less tool_calls — stripped (they can never be paired; a provider
 *     rejects them); an assistant left with zero calls loses the property.
 *  4. Reused ids — each completed round owns its results. Duplicate
 *     declarations inside one assistant message are collapsed.
 *  5. Duplicate results for one id — first real result wins over a placeholder.
 *  6. Results ordered BEFORE their call — relocated to the canonical slot.
 *
 * Idempotent: repairing a repaired transcript is a no-op.
 *
 * @returns Repaired message array (new array, original not mutated).
 */
export function repairToolCallPairs(messages: CodeBuddyMessage[]): CodeBuddyMessage[] {
  const reserved = new Set<string>();
  const result: CodeBuddyMessage[] = [];
  let start = 0;
  for (let i = 0; i <= messages.length; i++) {
    const message = messages[i];
    if (!message || startsTurn(message)) {
      result.push(...repairTurn(messages.slice(start, i)));
      start = i;
    }
    if (message && hasToolCalls(message)) {
      for (const call of message.tool_calls) if (isPairableCall(call)) reserved.add(call.id);
    }
  }

  // Walk canonical groups backwards so the newest wire ids survive unchanged.
  const seen = new Set<string>();
  let serial = 0;
  for (let end = result.length; end > 0;) {
    const index = groupStart(result, end - 1);
    const message = result[index]!;
    if (hasToolCalls(message)) {
      const aliases = new Map<string, string>();
      for (const { id } of message.tool_calls) {
        if (seen.has(id)) {
          let alias: string;
          do { alias = 'history_' + ++serial; } while (reserved.has(alias));
          aliases.set(id, alias);
        }
        seen.add(id);
      }
      if (aliases.size) {
        const native = (message as CodeBuddyMessage).anthropic_content;
        result[index] = {
          ...message,
          tool_calls: message.tool_calls.map(call => ({ ...call, id: aliases.get(call.id) ?? call.id })),
          ...(native && { anthropic_content: native.map(block =>
            block.type === 'tool_use' && aliases.has(String(block.id))
              ? { ...block, id: aliases.get(String(block.id))! } : block) }),
        };
        for (let j = index + 1; j < end; j++) {
          const tool = result[j]!;
          if (tool.role === 'tool' && aliases.has(tool.tool_call_id)) {
            result[j] = { ...tool, tool_call_id: aliases.get(tool.tool_call_id)! };
          }
        }
      }
    }
    end = index;
  }
  return result;
}

function repairTurn(messages: CodeBuddyMessage[]): CodeBuddyMessage[] {
  // Each id belongs to its closest preceding declaration in this request.
  // Never give an older unfinished call the result of a later retry.
  const owners = new Map<string, number>();
  const early = new Map<string, CodeBuddyMessage>();
  const groups = new Map<number, Map<string, CodeBuddyMessage | undefined>>();
  for (const [i, msg] of messages.entries()) {
    if (hasToolCalls(msg)) {
      const group = new Map<string, CodeBuddyMessage | undefined>();
      groups.set(i, group);
      for (const call of msg.tool_calls) {
        if (!isPairableCall(call) || group.has(call.id)) continue;
        const previous = owners.get(call.id);
        owners.set(call.id, i);
        group.set(call.id, previous === undefined ? early.get(call.id) : undefined);
      }
    } else if (msg.role === 'tool' && msg.tool_call_id) {
      const id = msg.tool_call_id;
      const owner = owners.get(id);
      const group = owner === undefined ? early : groups.get(owner)!;
      const prior = group.get(id);
      if (!prior || prior.content === '[result lost during compaction]') group.set(id, msg);
    }
  }

  const result: CodeBuddyMessage[] = [];
  for (const [i, msg] of messages.entries()) {
    if (msg.role === 'tool') continue;
    const nativeContent = msg.anthropic_content;
    if (hasToolCalls(msg)) {
      const group = groups.get(i)!;
      const remaining = new Set(group.keys());
      const declared = msg.tool_calls.filter(tc => isPairableCall(tc) && remaining.delete(tc.id));
      const validCalls = declared.filter(call => {
        const value = group.get(call.id);
        return value && value.content !== '[result lost during compaction]';
      });
      const missing = declared.filter(call => !validCalls.includes(call));
      // Anthropic replays native blocks instead of tool_calls. Strip stale
      // tool_use blocks too, while retaining signed thinking and text.
      const nativeIds = new Set(validCalls.map(call => call.id));
      const blocks = nativeContent?.filter(block =>
        block.type !== 'tool_use' || nativeIds.delete(String(block.id)));
      const assistant = blocks?.length === nativeContent?.length
        ? msg : { ...msg, anthropic_content: blocks };
      if (validCalls.length) {
        result.push(validCalls.length === msg.tool_calls.length
          ? assistant : { ...assistant, tool_calls: validCalls });
        for (const call of validCalls) result.push(group.get(call.id)!);
      } else {
        const { tool_calls: _stripped, ...rest } = assistant;
        if (!missing.length || rest.content || blocks?.length) result.push(rest as CodeBuddyMessage);
      }
      for (const call of missing) {
        result.push({
          role: 'assistant',
          content: `[Missing tool result: ${call.function.name} (${call.id})]`,
        });
      }
      continue;
    }

    result.push(msg);
  }

  return result;
}
