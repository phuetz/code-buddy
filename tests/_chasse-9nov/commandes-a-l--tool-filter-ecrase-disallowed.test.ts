/**
 * Chasse aux bugs 2026-11-09 — zone commandes-a-l.
 *
 * Affirmé : `--enabled-tools/--disabled-tools` (src/index.ts ~2384) recrée le
 * filtre sans reprendre celui posé par `--allowed-tools/--disallowed-tools`
 * (~2351), puis `setToolFilter()` remplace tout. Un outil interdit par
 * `--disallowed-tools` redevient visible pour le modèle.
 *
 * Ce test lance la vraie CLI (tsx src/index.ts) contre un fournisseur factice
 * sur la boucle locale, enregistre les `tools` envoyés au modèle, et affirme le
 * comportement CORRECT : `bash`, interdit par `--disallowed-tools`, ne doit pas
 * apparaître même si `--disabled-tools` est aussi passé.
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { repoScratchRoot } from '../helpers/tmp.js';

const CLI_TIMEOUT_MS = 60_000;
let activeChild: ChildProcess | undefined;

interface Provider {
  server: http.Server;
  port: number;
  toolNamesPerRequest: string[][];
}

function startProvider(): Promise<Provider> {
  const toolNamesPerRequest: string[][] = [];
  const server = http.createServer((request, response) => {
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', chunk => {
      raw += chunk;
    });
    request.on('end', () => {
      try {
        const body = JSON.parse(raw) as { tools?: Array<{ function?: { name?: string } }> };
        if (Array.isArray(body.tools)) {
          toolNamesPerRequest.push(body.tools.map(tool => tool.function?.name ?? ''));
        }
      } catch {
        // GET or non-JSON body: nothing to record.
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({
        id: 'chatcmpl-chasse-tool-filter',
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: 'qa-mock-model',
        choices: [
          { index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Expected TCP server address'));
        return;
      }
      resolve({ server, port: address.port, toolNamesPerRequest });
    });
  });
}

function runCli(port: number, tempDir: string, extraArgs: string[]): Promise<{
  exitCode: number | null;
  stdout: string;
  stderr: string;
}> {
  const homeDir = path.join(tempDir, 'home');
  const cleanEnv = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => typeof entry[1] === 'string',
    ),
  );
  const child = spawn(process.execPath, [
    path.resolve('node_modules/tsx/dist/cli.mjs'),
    path.resolve('src/index.ts'),
    '--prompt',
    'Run the shell command ls with bash and search the web for news',
    '--api-key',
    'test-key',
    '--base-url',
    `http://127.0.0.1:${port}/v1`,
    '--model',
    'qa-mock-model',
    '--max-tool-rounds',
    '1',
    '--no-self-heal',
    '--ephemeral',
    '--output-format',
    'text',
    ...extraArgs,
  ], {
    cwd: tempDir,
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
  });
  activeChild = child;

  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const timeout = setTimeout(() => {
      child.kill();
      reject(new Error(`CLI timed out after ${CLI_TIMEOUT_MS}ms\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, CLI_TIMEOUT_MS);
    child.stdout.on('data', chunk => {
      stdout += chunk;
    });
    child.stderr.on('data', chunk => {
      stderr += chunk;
    });
    child.once('error', error => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once('close', exitCode => {
      clearTimeout(timeout);
      resolve({ exitCode, stdout, stderr });
    });
  });
}

describe('CLI tool filter: --disallowed-tools survives --disabled-tools', () => {
  let tempDir: string;
  let provider: Provider | undefined;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(repoScratchRoot(process.cwd()), 'tmp-chasse-tool-filter-'));
  });

  afterEach(async () => {
    const child = activeChild;
    activeChild = undefined;
    if (child && child.exitCode === null && child.signalCode === null) {
      const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
      child.kill('SIGKILL');
      await closed;
    }
    if (provider) {
      const server = provider.server;
      await new Promise<void>(resolve => server.close(() => resolve()));
      provider = undefined;
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  async function toolsSentToModel(extraArgs: string[]): Promise<string[]> {
    provider = await startProvider();
    const result = await runCli(provider.port, tempDir, extraArgs);
    expect(result.exitCode, `stderr:\n${result.stderr}`).toBe(0);
    expect(provider.toolNamesPerRequest.length, 'no chat request carried a tools array').toBeGreaterThan(0);
    return [...new Set(provider.toolNamesPerRequest.flat())];
  }

  it('control: bash is offered to the model when no filter is set', async () => {
    const names = await toolsSentToModel([]);
    expect(names).toContain('bash');
  }, 90_000);

  it('control: --disallowed-tools bash alone hides bash', async () => {
    const names = await toolsSentToModel(['--disallowed-tools', 'bash']);
    expect(names).not.toContain('bash');
  }, 90_000);

  it('--disallowed-tools bash still hides bash when --disabled-tools web_* is also given', async () => {
    const names = await toolsSentToModel(['--disallowed-tools', 'bash', '--disabled-tools', 'web_*']);
    expect(names.filter(name => name.startsWith('web_'))).toEqual([]);
    expect(names).not.toContain('bash');
  }, 90_000);
});
