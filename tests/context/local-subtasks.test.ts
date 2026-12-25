import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SmartCompactionEngine } from '../../src/context/smart-compaction.js';
import { PrecompactionFlusher } from '../../src/context/precompaction-flush.js';
import { logger } from '../../src/utils/logger.js';

const requests: string[] = [];
let content = '';
let status = 200;
let stall = false;
const server = createServer(async (req, res) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  requests.push(body);
  if (stall) {
    res.writeHead(200);
    res.flushHeaders();
    return;
  }
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ done: true, message: { content } }));
});
let profile: string;
let baseUrl: string;

async function configure(url = baseUrl, timeoutMs = 2000) {
  await writeFile(path.join(profile, '.codebuddy', 'local-subtasks.json'),
    JSON.stringify({ baseUrl: url, model: 'test-local', timeoutMs }));
}

beforeEach(async () => {
  requests.length = 0;
  content = 'Local summary';
  status = 200;
  stall = false;
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP address');
  baseUrl = `http://127.0.0.1:${address.port}`;
  profile = await mkdtemp(path.join(tmpdir(), 'local-subtasks-'));
  await mkdir(path.join(profile, '.codebuddy'));
  vi.stubEnv('CODEBUDDY_HOME', profile);
  vi.stubEnv('CODEBUDDY_LOCAL_SUBTASKS', 'true');
  await configure();
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(profile, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const history = ['Keep the blue label.', 'Confirmed.', 'Check it.', 'Check complete.'].map(
  (text, index) => ({ role: index % 2 ? 'assistant' as const : 'user' as const, content: text }),
);

it('uses the configured model for compaction while retaining failed tool attempts', async () => {
  const engine = new SmartCompactionEngine({ maxTokens: 10, channelType: 'cli', provider: 'openai' });
  const latest = { role: 'user' as const, content: 'Continue the task' };
  const result = await engine.compact([
    ...history,
    { role: 'assistant', content: '', tool_calls: [
      { id: 'check', type: 'function', function: { name: 'verify', arguments: '{}' } },
    ] },
    { role: 'tool', tool_call_id: 'check', content: 'Error: blue label missing' },
    latest,
  ]);
  expect(result.messages.at(-1)).toEqual(latest);
  expect(requests[0]).not.toContain(latest.content);
  const summary = JSON.stringify(result.messages);
  expect(summary).toContain(content);
  expect(summary).toContain('blue label missing');
  expect(requests.map(body => JSON.parse(body).model)).toEqual(['test-local']);
});

it('routes the precompaction memory summary through the native endpoint', async () => {
  content = 'NO_REPLY';
  const fallback = vi.fn(async () => 'NO_REPLY');
  expect((await new PrecompactionFlusher().flush(history, fallback, profile)).suppressed).toBe(true);
  expect(fallback).not.toHaveBeenCalled();
  expect(requests).toHaveLength(1);
  expect(JSON.parse(requests[0]!).messages[0].content).toContain('explicitly stated');
});

it('without opt-in passes identical memory messages to the normal provider', async () => {
  vi.stubEnv('CODEBUDDY_LOCAL_SUBTASKS', undefined);
  const fallback = vi.fn(async () => 'NO_REPLY');
  await new PrecompactionFlusher().flush(history, fallback, profile);
  expect(fallback).toHaveBeenCalledOnce();
  expect(requests).toHaveLength(0);
});

it('falls back on HTTP error, empty content, stalled body, or closed port and warns once', async () => {
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  const fallback = vi.fn(async () => 'NO_REPLY');
  const flush = () => new PrecompactionFlusher().flush(history, fallback, profile);
  status = 503;
  await flush();
  status = 200;
  content = ' ';
  await flush();
  stall = true;
  await configure(baseUrl, 80);
  await flush();
  expect(requests).toHaveLength(3);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await flush();
  expect(fallback).toHaveBeenCalledTimes(4);
  expect(warn).toHaveBeenCalledTimes(1);
});

it('uses a local title or the existing CLI heuristic', async () => {
  const { generateSessionTitle } = await import('../../src/utils/conversation-title.js');
  content = 'Blue label';
  expect(await generateSessionTitle('fix missing label')).toBe('Blue label');
  vi.stubEnv('CODEBUDDY_LOCAL_SUBTASKS', undefined);
  expect(await generateSessionTitle('fix missing label')).toBe('Fix missing label');
  expect(requests).toHaveLength(1);
});

it('preserves the full compression prompt on local failure or insufficient local context', async () => {
  const { compressContext } = await import('../../src/commands/compress.js');
  const fallback = vi.fn(async (_prompt: string) => 'normal summary');
  const transcript = [{ role: 'user' as const, content: 'Preserve the decision.' }];
  const compress = () => compressContext(transcript, fallback, () => 2000);
  expect((await compress()).summary).toBe(content);
  status = 500;
  expect((await compress()).summary).toBe('normal summary');
  await writeFile(path.join(profile, '.codebuddy', 'local-subtasks.json'),
    JSON.stringify({ baseUrl, contextTokens: 128 }));
  expect((await compress()).summary).toBe('normal summary');
  vi.stubEnv('CODEBUDDY_LOCAL_SUBTASKS', undefined);
  expect((await compress()).summary).toBe('normal summary');
  expect(new Set(fallback.mock.calls.map(([prompt]) => prompt)).size).toBe(1);
  expect(requests).toHaveLength(2);
});

it('refuses a non-loopback endpoint before fetch', async () => {
  await configure('https://example.invalid');
  const fetchSpy = vi.spyOn(globalThis, 'fetch');
  const fallback = vi.fn(async () => 'NO_REPLY');
  await new PrecompactionFlusher().flush(history, fallback, profile);
  expect(fetchSpy).not.toHaveBeenCalled();
  expect(fallback).toHaveBeenCalledOnce();
});
