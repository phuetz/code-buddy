import { mkdtemp } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeTmpDir, removeTestDir, repoScratchRoot } from '../helpers/tmp.js';
import { CLI_DEADLINE_MS, CLI_TEST_TIMEOUT_MS, inOwnProcessGroup, killCliGroup } from '../helpers/cli-process.js';

interface ProviderProbe {
  server: http.Server;
  port: number;
  getRequestBodies: () => string[];
}

interface CliResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

let qaRoot = '';
let provider: ProviderProbe;

async function startProvider(): Promise<ProviderProbe> {
  const requestBodies: string[] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      requestBodies.push(Buffer.concat(chunks).toString('utf8'));
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        id: 'verifix1-headless-slash',
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: 'verifix1-model',
        choices: [{
          index: 0,
          message: { role: 'assistant', content: 'CLI_ROUTE_LLM_SENTINEL' },
          finish_reason: 'stop',
        }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new Error('Expected TCP server address');
  }
  return { server, port: address.port, getRequestBodies: () => [...requestBodies] };
}

async function runCli(prompt: string, homeDir: string): Promise<CliResult> {
  const cleanEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
  const child = spawn(process.execPath, [
    path.resolve('node_modules/tsx/dist/cli.mjs'),
    path.resolve('src/index.ts'),
    '--prompt',
    prompt,
    '--api-key',
    'verifix1-test-key',
    '--base-url',
    `http://127.0.0.1:${provider.port}/v1`,
    '--model',
    'verifix1-model',
    '--max-tool-rounds',
    '1',
    '--no-self-heal',
    '--ephemeral',
    '--quiet',
    '--disabled-tools',
    '*',
    '--output-format',
    'text',
  ], inOwnProcessGroup({
    cwd: process.cwd(),
    env: {
      ...cleanEnv,
      HOME: homeDir,
      USERPROFILE: homeDir,
      CODEBUDDY_SESSIONS_DIR: path.join(homeDir, '.codebuddy', 'sessions'),
      CODEBUDDY_RUNS_DIR: path.join(homeDir, '.codebuddy', 'runs'),
      CODEBUDDY_DISABLE_MCP: 'true',
      CODEBUDDY_HEADLESS: 'true',
      CODEBUDDY_REQUEST_TIMEOUT_MS: '5000',
      LOG_LEVEL: 'error',
      NODE_ENV: 'development',
      NO_COLOR: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  }));

  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const timeout = setTimeout(() => {
      killCliGroup(child);
      reject(new Error(`CLI timed out\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, CLI_DEADLINE_MS);
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once('close', (exitCode) => {
      clearTimeout(timeout);
      resolve({ exitCode, stdout, stderr });
    });
  });
}

describe('VERIFIX1: CLI headless slash routing', () => {
  beforeAll(async () => {
    qaRoot = makeTmpDir('verifix1-', repoScratchRoot(process.cwd()));
    provider = await startProvider();
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => provider.server.close(() => resolve()));
    removeTestDir(qaRoot);
  });

  it('routes buddy -p "/batch" through the slash dispatcher', async () => {
    const homeDir = await mkdtemp(path.join(qaRoot, 'batch-home-'));
    const requestsBefore = provider.getRequestBodies().length;
    const result = await runCli('/batch', homeDir);
    const promptRequests = provider
      .getRequestBodies()
      .slice(requestsBefore)
      .filter((body) => body.includes('/batch'));

    // /batch sans instruction est une erreur d'usage : le dispatcher répond, code 1.
    expect(result.exitCode).toBe(1);
    expect(result.stdout).toContain('Usage: /batch');
    expect(result.stdout).not.toContain('CLI_ROUTE_LLM_SENTINEL');
    expect(promptRequests).toEqual([]);
  }, CLI_TEST_TIMEOUT_MS);

  it('routes buddy -p "/swarm help" through the slash dispatcher', async () => {
    const homeDir = await mkdtemp(path.join(qaRoot, 'swarm-home-'));
    const requestsBefore = provider.getRequestBodies().length;
    const result = await runCli('/swarm help', homeDir);
    const promptRequests = provider
      .getRequestBodies()
      .slice(requestsBefore)
      .filter((body) => body.includes('/swarm help'));

    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Usage: /swarm');
    expect(result.stdout).not.toContain('CLI_ROUTE_LLM_SENTINEL');
    expect(promptRequests).toEqual([]);
  }, CLI_TEST_TIMEOUT_MS);
});
