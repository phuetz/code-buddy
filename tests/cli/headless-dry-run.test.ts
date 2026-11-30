/**
 * `buddy -p … --dry-run` modified files: the headless branch returned before
 * the dry-run configuration, which only ran on the interactive path, so the
 * model's str_replace_editor call was applied. The control run (same edit
 * without --dry-run) proves the fake provider really drives an edit.
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { describe, it, expect } from 'vitest';

interface FakeProvider { port: number; requests: () => number; close: () => Promise<void> }

/**
 * OpenAI-compatible fake: until the transcript holds a tool result it asks
 * for one str_replace_editor call, then answers "done". Streams SSE when the
 * request asks for it (the agent loop streams); probes get an empty list.
 */
async function startEditingProvider(filePath: string): Promise<FakeProvider> {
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
          name: 'str_replace_editor',
          arguments: JSON.stringify({ path: filePath, old_str: 'OLD-VALUE', new_str: 'NEW-VALUE' }),
        },
      };
      const finish = done ? 'stop' : 'tool_calls';
      if (parsed.stream) {
        const chunk = (delta: object, finishReason: string | null): string =>
          `data: ${JSON.stringify({ id: 'c', object: 'chat.completion.chunk', created: 1, model: 'qa-mock-model', choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(done
          ? chunk({ role: 'assistant', content: 'done' }, null)
          : chunk({ role: 'assistant', tool_calls: [{ index: 0, ...toolCall }] }, null));
        res.write(chunk({}, finish));
        res.end('data: [DONE]\n\n');
        return;
      }
      const message = done ? { role: 'assistant', content: 'done' } : { role: 'assistant', content: null, tool_calls: [toolCall] };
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

interface HeadlessResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  credentialsPersisted: boolean;
  endpointPersisted: boolean;
}

function runHeadless(port: number, workDir: string, extraArgs: string[]): Promise<HeadlessResult> {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-headless-dry-run-home-'));
  const env = Object.fromEntries(
    Object.entries(process.env).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && entry[0] !== 'FORCE_COLOR'),
  );
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [
      path.resolve('node_modules/tsx/dist/cli.mjs'),
      path.resolve('src/index.ts'),
      '--directory', workDir,
      '--prompt', 'replace OLD-VALUE by NEW-VALUE in edit-me.txt',
      '--api-key', 'test-key',
      '--base-url', `http://127.0.0.1:${port}/v1`,
      '--model', 'qa-mock-model',
      '--max-tool-rounds', '3',
      '--no-self-heal',
      '--ephemeral',
      '--quiet',
      '--permission-mode', 'acceptEdits',
      ...extraArgs,
      '--output-format', 'json',
    ], {
      cwd: process.cwd(),
      env: {
        ...env,
        CODEBUDDY_DISABLE_MCP: 'true',
        CODEBUDDY_HEADLESS: 'true',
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
      const credentialsPersisted = fs.existsSync(path.join(home, '.codebuddy', 'credentials.enc'));
      const settings = path.join(home, '.codebuddy', 'user-settings.json');
      const endpointPersisted = fs.existsSync(settings)
        && JSON.parse(fs.readFileSync(settings, 'utf8')).baseURL === `http://127.0.0.1:${port}/v1`;
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      resolve({ exitCode, stdout, stderr, credentialsPersisted, endpointPersisted });
    });
  });
}

describe('headless --dry-run', () => {
  async function editWith(extraArgs: string[]) {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-headless-dry-run-work-'));
    const file = path.join(workDir, 'edit-me.txt');
    fs.writeFileSync(file, 'line1\nOLD-VALUE\nline3\n');
    const provider = await startEditingProvider(file);
    try {
      const result = await runHeadless(provider.port, workDir, extraArgs);
      return { ...result, content: fs.readFileSync(file, 'utf-8'), requests: provider.requests() };
    } finally {
      await provider.close();
      fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }

  it('control: without --dry-run the edit is applied', async () => {
    const { content, requests, exitCode, credentialsPersisted, endpointPersisted } = await editWith([]);
    expect(exitCode).toBe(0);
    expect(requests).toBeGreaterThanOrEqual(2);
    expect(content).toBe('line1\nNEW-VALUE\nline3\n');
    expect(credentialsPersisted).toBe(false);
    expect(endpointPersisted).toBe(false);
  }, 90_000);

  it('leaves the file untouched with --dry-run', async () => {
    const { content, requests } = await editWith(['--dry-run']);
    expect(requests).toBeGreaterThanOrEqual(2);
    expect(content).toBe('line1\nOLD-VALUE\nline3\n');
  }, 90_000);

  it('persists connection overrides only with the explicit --save-settings opt-in', async () => {
    const result = await editWith(['--save-settings']);
    expect(result.exitCode).toBe(0);
    expect(result.requests).toBeGreaterThanOrEqual(2);
    expect(result.content).toBe('line1\nNEW-VALUE\nline3\n');
    expect(result.credentialsPersisted).toBe(true);
    expect(result.endpointPersisted).toBe(true);
  }, 90_000);
});
