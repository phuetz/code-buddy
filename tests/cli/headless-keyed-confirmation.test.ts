import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { afterAll, beforeAll, describe, it, expect } from 'vitest';
import { makeTmpDir, removeTestDir, repoScratchRoot } from '../helpers/tmp.js';

// CB014_QA_ROOT (opérateur) garde son dossier ; sinon un dossier unique sous tmp/ du dépôt, supprimé en fin de fichier.
const qaRootOverride = process.env.CB014_QA_ROOT;
let qaRoot = '';

beforeAll(() => {
  qaRoot = qaRootOverride ?? makeTmpDir('headless-keyed-', repoScratchRoot(process.cwd()));
  fs.mkdirSync(qaRoot, { recursive: true });
});

afterAll(() => {
  if (!qaRootOverride) removeTestDir(qaRoot);
});

interface FakeProvider { port: number; requests: () => number; close: () => Promise<void> }

/**
 * OpenAI-compatible fake: until the transcript holds a tool result it asks
 * for one str_replace_editor call, then answers "done". Streams SSE when the
 * request asks for it (the agent loop streams); probes get an empty list.
 */
async function startEditingProvider(filePath: string, reply = 'done'): Promise<FakeProvider> {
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
      const parsed = JSON.parse(body || '{}') as { stream?: boolean; messages?: Array<{ role: string }> };
      const done = (parsed.messages ?? []).some((m) => m.role === 'tool');
      const toolCall = {
        id: 'call_dry_run_1',
        type: 'function',
        function: {
          name: 'create_file',
          arguments: JSON.stringify({ path: filePath, content: 'headless-created' }),
        },
      };
      const finish = done ? 'stop' : 'tool_calls';
      if (parsed.stream) {
        const chunk = (delta: object, finishReason: string | null): string =>
          `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'qa-mock-model', choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(done
          ? chunk({ role: 'assistant', content: reply }, null)
          : chunk({ role: 'assistant', tool_calls: [{ index: 0, ...toolCall }] }, null));
        res.write(chunk({}, finish));
        res.end('data: [DONE]\n\n');
        return;
      }
      const message = done ? { role: 'assistant', content: reply } : { role: 'assistant', content: null, tool_calls: [toolCall] };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: `chatcmpl-dry-run-${requests}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: 'qa-mock-model',
        choices: [{ index: 0, message, finish_reason: finish }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP server address');
  return {
    port: address.port,
    requests: () => requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function runHeadless(port: number, workDir: string, extraArgs: string[]): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  const home = fs.mkdtempSync(path.join(qaRoot, 'cli-home-'));
  const env = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[0] !== 'FORCE_COLOR'),
  );
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      path.resolve('node_modules/tsx/dist/cli.mjs'),
      path.resolve('src/index.ts'),
      '--directory', workDir,
      '--prompt', 'Create the requested file',
      '--api-key', 'test-key',
      '--base-url', `http://127.0.0.1:${port}/v1`,
      '--model', 'qa-mock-model',
      '--max-tool-rounds', '3',
      '--no-self-heal',
      '--ephemeral',
      '--quiet',
      ...extraArgs,
      '--output-format', 'json',
    ], {
      cwd: process.cwd(),
      env: {
        ...env,
        CODEBUDDY_DISABLE_MCP: 'true',
        CODEBUDDY_REQUEST_TIMEOUT_MS: '5000',
        LOG_LEVEL: 'error',
        NO_COLOR: '1',
        HOME: home,
        USERPROFILE: home,
        CODEBUDDY_SESSIONS_DIR: path.join(home, '.codebuddy', 'sessions'),
        CODEBUDDY_RUNS_DIR: path.join(home, '.codebuddy', 'runs'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => {
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      reject(error);
    });
    child.on('close', (exitCode) => {
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      resolve({ exitCode, stdout, stderr });
    });
  });
}

describe('headless generic tool confirmation', () => {
  it.each([false, true])('preserves the answer after a protected write (output schema: %s)', async withSchema => {
    const workDir = fs.mkdtempSync(path.join(qaRoot, 'cli-work-'));
    const file = path.join(workDir, '.codebuddy', 'settings.json');
    const reply = JSON.stringify({ status: 'write refused' });
    const provider = await startEditingProvider(file, reply);
    const args = ['--permission-mode', 'dontAsk'];
    try {
      if (withSchema) {
        const schema = path.join(workDir, 'schema.json');
        fs.writeFileSync(schema, JSON.stringify({ type: 'object', required: ['status'] }));
        args.push('--output-schema', schema);
      }
      const result = await runHeadless(provider.port, workDir, args);
      expect(result.exitCode, result.stderr + result.stdout).toBe(0);
      const parsed = JSON.parse(result.stdout);
      expect(parsed.messages.find((m: { role: string }) => m.role === 'tool')?.content).toContain('sec-default');
      expect(fs.existsSync(file)).toBe(false);
      const notice = 'A requested tool action was blocked';
      expect(parsed.result).toContain(reply);
      if (withSchema) {
        expect(JSON.parse(parsed.result)).toEqual({ status: 'write refused' });
        expect(result.stderr).toContain(notice);
      } else {
        expect(parsed.result).toContain(notice);
      }
    } finally {
      await provider.close();
    }
  }, 60_000);

  it.each([
    { mode: 'default', args: [], writes: false },
    { mode: 'acceptEdits', args: ['--permission-mode', 'acceptEdits'], writes: true },
  ])('requires authorization for file creation in headless $mode mode', async ({ args, writes }) => {
    const workDir = fs.mkdtempSync(path.join(qaRoot, 'cli-work-'));
    const file = path.join(workDir, 'created.txt');
    const provider = await startEditingProvider(file);
    try {
      const result = await runHeadless(provider.port, workDir, args);
      if (process.env.CB014_TRACE) fs.writeFileSync(process.env.CB014_TRACE, JSON.stringify(result, null, 2));
      expect(result.exitCode, result.stderr + result.stdout).toBe(0);
      expect(provider.requests()).toBeGreaterThanOrEqual(2);
      const transcript = JSON.parse(result.stdout) as { messages: Array<{ role: string; content?: string }> };
      const toolResult = transcript.messages.find(message => message.role === 'tool')?.content;
      if (writes) {
        expect(toolResult).toContain('headless-created');
        expect(fs.readFileSync(file, 'utf8')).toBe('headless-created');
      } else {
        expect(toolResult).toContain('User cancelled execution');
        expect(fs.existsSync(file)).toBe(false);
      }
    } finally {
      await provider.close();
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }, 90_000);
});
