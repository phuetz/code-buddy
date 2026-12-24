import { guardedModelFetch } from './address-key.js';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import defaults from '../config/data/local-subtasks.json' with { type: 'json' };
import {
  ollamaNativeChatUrl,
  toOllamaNativeRequest,
  type OllamaNativeChatResponse,
} from '../codebuddy/providers/ollama-native-transport.js';
import { logger } from '../utils/logger.js';
import { sanitizeModelOutput } from '../utils/output-sanitizer.js';

const positive = z.number().int().positive();
const settings = z.object({
  baseUrl: z.string().url().refine(value => {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol)
      && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
      && !url.username && !url.password && !url.search && !url.hash
      && ['/', '/v1', '/v1/'].includes(url.pathname);
  }),
  model: z.string().trim().min(1).refine(model => !/[:-]cloud$/i.test(model)),
  timeoutMs: positive.max(2_147_483_647),
  contextTokens: positive,
  outputTokens: positive,
}).strict();

async function readSettings() {
  const file = path.join(process.env.CODEBUDDY_HOME || homedir(), '.codebuddy', 'local-subtasks.json');
  let overrides: unknown = {};
  try {
    overrides = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return settings.parse({ ...defaults, ...settings.partial().parse(overrides) });
}

let warned = false;
type TextMessage = { role: 'user' | 'assistant' | 'system'; content: string };

/** A null result delegates to the caller's original provider and fallback policy. */
export async function tryLocalSubtask(messages: TextMessage[]): Promise<string | null> {
  if (process.env.CODEBUDDY_LOCAL_SUBTASKS !== 'true') return null;
  try {
    const cfg = await readSettings();
    // Ollama can silently discard the oldest input at its context limit.
    // Use a conservative UTF-8 byte bound for these short text-only tasks.
    const inputBound = messages.reduce((total, msg) => total + Buffer.byteLength(msg.content) + 16, 0);
    if (inputBound + cfg.outputTokens >= cfg.contextTokens) return null;
    const body = toOllamaNativeRequest({
      model: cfg.model, messages, temperature: 0, max_tokens: cfg.outputTokens,
    }, cfg.contextTokens);
    const res = await guardedModelFetch()(ollamaNativeChatUrl(cfg.baseUrl), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(cfg.timeoutMs),
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error('HTTP error');
    }
    const data: OllamaNativeChatResponse = await res.json();
    const text = sanitizeModelOutput(data.message?.content ?? '').trim();
    if (data.done !== true || data.done_reason === 'length' || !text) throw new Error('Incomplete reply');
    return text;
  } catch {
    if (!warned) {
      warned = true;
      logger.warn('Local Ollama subtask unavailable or incomplete. Using normal session handling.');
    }
    return null;
  }
}
