/**
 * `--max-price` has a Commander default ("10.0"), and the CLI copied it into
 * `process.env.MAX_COST` on every run. A budget set in the environment
 * (`MAX_COST=0.0005 buddy -p …`) was therefore overwritten with $10 and the
 * session kept spending past it. The control (no budget) proves the fake
 * provider keeps the agent working across rounds.
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { describe, it, expect } from 'vitest';

/** Always asks for one more list_directory call (streamed when requested). */
async function startLoopingProvider(model: string): Promise<{ port: number; requests: () => number; close: () => Promise<void> }> {
  let requests = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      if (req.method !== 'POST' || !/chat\/completions/.test(req.url ?? '')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [] }));
        return;
      }
      requests += 1;
      const toolCall = { id: `call_loop_${requests}`, type: 'function', function: { name: 'list_directory', arguments: JSON.stringify({ path: '.' }) } };
      if ((JSON.parse(body || '{}') as { stream?: boolean }).stream) {
        const chunk = (delta: object, finish: string | null): string =>
          `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(chunk({ role: 'assistant', tool_calls: [{ index: 0, ...toolCall }] }, null));
        res.write(chunk({}, 'tool_calls'));
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 } })}\n\n`);
        res.end('data: [DONE]\n\n');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: `chatcmpl-loop-${requests}`, object: 'chat.completion', created: 1, model,
        choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [toolCall] }, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 1000, completion_tokens: 100, total_tokens: 1100 },
      }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP server address');
  return { port: address.port, requests: () => requests, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

async function runWithEnv(extraEnv: Record<string, string>, model = 'grok-3'): Promise<number> {
  const provider = await startLoopingProvider(model);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-max-cost-env-home-'));
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-max-cost-env-work-'));
  const env = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] =>
      typeof entry[1] === 'string' && entry[0] !== 'FORCE_COLOR' && entry[0] !== 'MAX_COST'),
  );
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, [
        path.resolve('node_modules/tsx/dist/cli.mjs'),
        path.resolve('src/index.ts'),
        '--directory', work,
        '--prompt', 'list the directory',
        '--api-key', 'test-key',
        '--base-url', `http://127.0.0.1:${provider.port}/v1`,
        '--model', model,
        '--max-tool-rounds', '6',
        '--no-self-heal', '--ephemeral', '--quiet',
        '--output-format', 'json',
      ], {
        cwd: process.cwd(),
        env: {
          ...env,
          ...extraEnv,
          CODEBUDDY_DISABLE_MCP: 'true',
          CODEBUDDY_HEADLESS: 'true',
          CODEBUDDY_REQUEST_TIMEOUT_MS: '5000',
          LOG_LEVEL: 'error',
          NO_COLOR: '1',
          HOME: home,
          USERPROFILE: home,
        },
        stdio: ['ignore', 'ignore', 'ignore'],
      });
      child.on('error', reject);
      child.on('close', () => resolve());
    });
    return provider.requests();
  } finally {
    await provider.close();
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

describe('MAX_COST from the environment', () => {
  it('does not invent a bill for an unknown model served locally', async () => {
    expect(await runWithEnv({ MAX_COST: '0.0005' }, 'qa-mock-model')).toBeGreaterThanOrEqual(4);
  }, 120_000);

  it('control: without a budget the agent keeps calling the provider', async () => {
    expect(await runWithEnv({})).toBeGreaterThanOrEqual(4);
  }, 120_000);

  it('stops the session once the environment budget is spent', async () => {
    expect(await runWithEnv({ MAX_COST: '0.0005' })).toBeLessThanOrEqual(2);
  }, 120_000);
});
