import { createHash } from 'node:crypto';
import type { CodeBuddyResponse } from '../client.js';

export interface AnthropicCacheRequest {
  kind: 'request';
  startedAt: string;
  model: string;
  stream: boolean;
  bodySha256: string;
  bodyBytes: number;
  toolsSha256: string;
  systemSha256: string;
  messageSha256: string[];
  /** Hash of the serialized [tools, stable system blocks] cache prefix. */
  stablePrefixSha256?: string;
  markers: Array<{ path: string; ttl: string }>;
  thinking: unknown;
  effort: unknown;
  maxTokens: unknown;
}

export interface AnthropicCacheResponse {
  kind: 'response';
  bodySha256: string;
  requestId: string | null;
  responseId: string;
  model: string;
  usage: NonNullable<CodeBuddyResponse['usage']>;
}

export type AnthropicCacheDiagnostic = AnthropicCacheRequest | AnthropicCacheResponse;

const hash = (text: string): string => createHash('sha256').update(text).digest('hex');
const hashValue = (value: unknown): string => hash(JSON.stringify(value));
const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' ? value as Record<string, unknown> : {};

/** The input MUST be the SDK's final serialized fetch body, not the builder object. */
export function measureAnthropicRequest(raw: string): AnthropicCacheRequest {
  const body = JSON.parse(raw) as Record<string, unknown>;
  const tools: unknown[] = Array.isArray(body.tools) ? body.tools : [];
  const system: unknown[] = Array.isArray(body.system) ? body.system : [];
  const messages: unknown[] = Array.isArray(body.messages) ? body.messages : [];
  const markers: AnthropicCacheRequest['markers'] = [];
  const mark = (value: unknown, path: string): boolean => {
    const control = asRecord(value).cache_control;
    if (!control) return false;
    markers.push({ path, ttl: String(asRecord(control).ttl ?? '5m') });
    return true;
  };
  tools.forEach((tool, i) => mark(tool, `tools[${i}]`));
  let lastStable = -1;
  system.forEach((block, i) => { if (mark(block, `system[${i}]`)) lastStable = i; });
  messages.forEach((message, i) => {
    const content = asRecord(message).content;
    if (Array.isArray(content)) content.forEach((block, j) => mark(block, `messages[${i}].content[${j}]`));
  });
  mark(body, 'request');
  if (markers.length > 4) throw new Error(`Anthropic cache allows at most four markers including automatic caching; got ${markers.length}`);
  return {
    kind: 'request', startedAt: new Date().toISOString(), model: String(body.model), stream: body.stream === true,
    bodySha256: hash(raw), bodyBytes: Buffer.byteLength(raw),
    toolsSha256: hashValue(tools), systemSha256: hashValue(system), messageSha256: messages.map(hashValue),
    ...(lastStable >= 0 ? { stablePrefixSha256: hashValue([tools, system.slice(0, lastStable + 1)]) } : {}),
    markers, thinking: body.thinking ?? null, effort: asRecord(body.output_config).effort ?? null,
    maxTokens: body.max_tokens,
  };
}
