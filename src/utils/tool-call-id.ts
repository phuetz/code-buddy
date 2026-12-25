import { randomUUID } from 'node:crypto';

/**
 * Id for a call that has none of its own. Strict OpenAI-compatible servers
 * accept at most 40 characters, so the dashes of the UUID are dropped.
 */
export function newToolCallId(prefix: 'tool' | 'text'): string {
  return `${prefix}_${randomUUID().replaceAll('-', '')}`;
}
