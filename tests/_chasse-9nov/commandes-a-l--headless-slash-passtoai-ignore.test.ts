/**
 * Chasse du 9/11 — zone commandes-a-l.
 *
 * `buddy -p "/pipeline code-review src"` : le gestionnaire renvoie
 * `{ handled: true, passToAI: true, prompt }`. Le TUI (client-dispatcher.ts)
 * et Cowork (slash-command-bridge.ts) envoient ce prompt au modèle ; le mode
 * headless doit faire de même. Ce test lance la vraie CLI contre un faux
 * serveur OpenAI local et vérifie que le prompt produit par la commande
 * atteint bien le modèle.
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

interface CliResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  bodies: string[];
}

const SENTINEL = 'CHASSE_9NOV_PASSTOAI_SENTINEL';

let server: http.Server;
let port = 0;
const bodies: string[] = [];

function childEnv(homeDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== 'string') continue;
    if (/KEY|TOKEN|SECRET|PASSWORD|CREDENTIAL/i.test(key)) continue;
    env[key] = value;
  }
  env.HOME = homeDir;
  env.USERPROFILE = homeDir;
  env.CODEBUDDY_SESSIONS_DIR = path.join(homeDir, '.codebuddy', 'sessions');
  env.CODEBUDDY_RUNS_DIR = path.join(homeDir, '.codebuddy', 'runs');
  env.CODEBUDDY_DISABLE_MCP = 'true';
  env.CODEBUDDY_HEADLESS = 'true';
  env.CODEBUDDY_PROVIDER_FALLBACK = 'false';
  env.CODEBUDDY_REQUEST_TIMEOUT_MS = '5000';
  env.LOG_LEVEL = 'error';
  env.NO_COLOR = '1';
  env.CI = '1';
  delete env.GROK_MODEL;
  delete env.CODEBUDDY_MODEL;
  return env;
}

function runCli(prompt: string): Promise<CliResult> {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chasse-passtoai-home-'));
  const args = [
    path.resolve('node_modules/tsx/dist/cli.mjs'),
    path.resolve('src/index.ts'),
    '--prompt', prompt,
    '--api-key', 'chasse-passtoai-test-key',
    '--base-url', `http://127.0.0.1:${port}/v1`,
    '--model', 'chasse-passtoai-test-model',
    '--max-tool-rounds', '1',
    '--no-self-heal',
    '--ephemeral',
    '--quiet',
    '--disabled-tools', '*',
    '--output-format', 'text',
  ];
  const before = bodies.length;
  const child = spawn(process.execPath, args, {
    cwd: process.cwd(),
    env: childEnv(homeDir),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin.end();

  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    // Garde-fou anti-processus orphelin, pas une attente de persistance.
    const guard = setTimeout(() => child.kill('SIGKILL'), 150_000);
    child.once('close', () => clearTimeout(guard));
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.once('error', (error) => {
      fs.rmSync(homeDir, { recursive: true, force: true });
      reject(error);
    });
    child.once('close', (exitCode) => {
      fs.rmSync(homeDir, { recursive: true, force: true });
      resolve({ exitCode, stdout, stderr, bodies: bodies.slice(before) });
    });
  });
}

function detail(result: CliResult): string {
  return `exit=${result.exitCode}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr.slice(0, 2000)}`;
}

describe('headless slash handled + passToAI', () => {
  beforeAll(async () => {
    server = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        bodies.push(`${request.method} ${request.url}\n${Buffer.concat(chunks).toString('utf8')}`);
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({
          id: 'chasse-passtoai-probe',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: 'chasse-passtoai-test-model',
          choices: [{
            index: 0,
            message: { role: 'assistant', content: SENTINEL },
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
    if (!address || typeof address === 'string') throw new Error('port serveur absent');
    port = address.port;
  });

  afterAll(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('témoin : le même texte envoyé sans slash atteint le modèle (le banc détecte un envoi)', async () => {
    const expectedPrompt = 'Run the code-review pipeline on: src';
    const result = await runCli(expectedPrompt);
    const sent = result.bodies.filter((body) => body.includes(expectedPrompt));
    console.log(`CAS temoin EXIT=${result.exitCode} REQUETES=${result.bodies.map((b) => b.split('\n')[0]).join(' | ')}`);
    expect(sent.length, detail(result)).toBeGreaterThan(0);
    expect(result.stdout, detail(result)).toContain(SENTINEL);
  }, 180_000);

  it('/pipeline code-review src : le prompt produit par la commande atteint le modèle', async () => {
    const result = await runCli('/pipeline code-review src');
    const expectedPrompt = 'Run the code-review pipeline on: src';
    const sent = result.bodies.filter((body) => body.includes(expectedPrompt));
    console.log(`CAS pipeline EXIT=${result.exitCode} REQUETES=${result.bodies.map((b) => b.split('\n')[0]).join(' | ')} STDOUT=${JSON.stringify(result.stdout.slice(0, 300))}`);

    expect(sent.length, `requêtes reçues par le modèle contenant le prompt du pipeline\n${detail(result)}`).toBeGreaterThan(0);
    expect(result.stdout, detail(result)).toContain(SENTINEL);
    expect(result.stdout, detail(result)).not.toContain('(slash command produced no output)');
    expect(result.exitCode, detail(result)).toBe(0);
  }, 180_000);
});
