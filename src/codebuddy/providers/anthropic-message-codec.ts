import type { CodeBuddyMessage, CodeBuddyResponse, CodeBuddyTool } from '../client.js';
import { buildStableDynamicSplit } from '../../optimization/cache-breakpoints.js';

/** Opaque provider blocks: never sanitize, reorder, or re-sign this transcript. */
export interface AnthropicContentBlock {
  type: string;
  [key: string]: unknown;
}

export interface AnthropicWireMessage {
  role: 'user' | 'assistant' | 'system';
  content: AnthropicContentBlock[];
}

export interface AnthropicUsage {
  iterations?: Array<Omit<AnthropicUsage, 'iterations'> & { type: string; model?: string }>;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
  cache_creation?: { ephemeral_5m_input_tokens: number; ephemeral_1h_input_tokens: number };
}

export function normalizeAnthropicUsage(usage: AnthropicUsage): NonNullable<CodeBuddyResponse['usage']> {
  const input = usage.input_tokens ?? 0;
  const read = usage.cache_read_input_tokens ?? 0;
  const write = usage.cache_creation_input_tokens ?? 0;
  const output = usage.output_tokens ?? 0;
  return {
    ...(usage.iterations ? { iterations: structuredClone(usage.iterations) } : {}),
    prompt_tokens: input + read + write,
    completion_tokens: output,
    total_tokens: input + read + write + output,
    cached_tokens: read,
    input_tokens: input,
    cache_read_input_tokens: read,
    cache_creation_input_tokens: write,
    ...(usage.cache_creation ? { cache_creation: { ...usage.cache_creation } } : {}),
  };
}

export function anthropicFinishReason(reason: string | null): string {
  if (reason === 'tool_use') return 'tool_calls';
  if (reason === 'max_tokens') return 'length';
  return reason === 'end_turn' || reason === 'stop_sequence' ? 'stop' : reason ?? 'stop';
}

function contentBlocks(content: CodeBuddyMessage['content']): AnthropicContentBlock[] {
  if (typeof content === 'string') return content ? [{ type: 'text', text: content }] : [];
  return (content ?? []).map(part => {
    if (part.type === 'text') return { type: 'text', text: part.text };
    if (part.type === 'refusal') return { type: 'text', text: part.refusal };
    if (part.type === 'image_url') {
      const data = /^data:(image\/(?:jpeg|png|gif|webp));base64,(.+)$/s.exec(part.image_url.url);
      return { type: 'image', source: data
        ? { type: 'base64', media_type: data[1], data: data[2] }
        : { type: 'url', url: part.image_url.url } };
    }
    throw new Error(`Anthropic Messages does not support content part: ${part.type}`);
  });
}

export function toAnthropicMessages(messages: CodeBuddyMessage[], _midConversationSystem = false): {
  system: AnthropicContentBlock[];
  messages: AnthropicWireMessage[];
} {
  const system: AnthropicContentBlock[] = [];
  const conversation: AnthropicWireMessage[] = [];
  for (const message of messages) {
    if (message.role === 'system' || message.role === 'developer') {
      // Fold all intermediate instructions into the system channel. Native
      // system roles have adjacency constraints that resumed histories violate.
      if (!system.length) {
        const text = typeof message.content === 'string' ? message.content : contentBlocks(message.content).map(block => {
          if (block.type !== 'text') throw new Error('Anthropic system content must contain text blocks');
          return String(block.text);
        }).join('\n\n');
        const { stablePrefix, dynamicSuffix } = message.anthropic_stable
          ? { stablePrefix: text, dynamicSuffix: '' }
          : buildStableDynamicSplit(text);
        if (stablePrefix) system.push({ type: 'text', text: stablePrefix, cache_control: { type: 'ephemeral' } });
        if (dynamicSuffix) system.push({ type: 'text', text: dynamicSuffix });
      } else system.push(...contentBlocks(message.content));
      continue;
    }
    if (message.role === 'function') throw new Error('Legacy function messages must be converted to tool results');
    const role = message.role === 'tool' ? 'user' : message.role;
    const content = message.role === 'tool'
      ? [{ type: 'tool_result', tool_use_id: message.tool_call_id, content: message.content }]
      : message.role === 'assistant' && message.anthropic_content
        ? structuredClone(message.anthropic_content)
        : contentBlocks(message.content);
    if (message.role === 'assistant' && !message.anthropic_content) {
      for (const call of message.tool_calls ?? []) {
        if (call.type !== 'function') throw new Error('Anthropic requires function tool calls');
        content.push({ type: 'tool_use', id: call.id, name: call.function.name,
          input: JSON.parse(call.function.arguments) as unknown });
      }
    }
    if (!content.length) continue;
    const last = conversation.at(-1);
    if (last?.role === role) last.content.push(...content);
    else conversation.push({ role, content });
  }
  return { system, messages: conversation };
}

export interface AnthropicWireTool {
  name: string;
  description: string;
  input_schema: CodeBuddyTool['function']['parameters'];
}

/** Canonicalize only schemas, never signed assistant blocks or old messages. */
export function canonicalizeTools(tools: CodeBuddyTool[]): CodeBuddyTool[] {
  const sorted = [...tools].sort((a, b) => a.function.name < b.function.name ? -1 : a.function.name > b.function.name ? 1 : 0);
  return JSON.parse(JSON.stringify(sorted, (_key, value: unknown) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0));
    }
    return value;
  })) as CodeBuddyTool[];
}

export function toAnthropicTools(tools: CodeBuddyTool[]): AnthropicWireTool[] {
  // The tool shape has no `type` field: the API infers custom tools from input_schema.
  return canonicalizeTools(tools).map(tool => ({ name: tool.function.name, description: tool.function.description,
    input_schema: structuredClone(tool.function.parameters) }));
}

export function anthropicAssistant(content: AnthropicContentBlock[]): CodeBuddyResponse['choices'][number]['message'] {
  const calls = content.filter(block => block.type === 'tool_use').map(block => ({
    id: String(block.id), type: 'function' as const,
    function: { name: String(block.name), arguments: JSON.stringify(block.input) },
  }));
  return {
    role: 'assistant',
    content: content.filter(block => block.type === 'text').map(block => String(block.text)).join('') || null,
    ...(calls.length ? { tool_calls: calls } : {}),
    anthropic_content: structuredClone(content),
  };
}
