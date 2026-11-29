/**
 * Chasse aux bogues 2026-11-09 (commandes-a-l) — reproduction.
 *
 * `buddy -p "/help"` sans --ephemeral sort en code 0, mais le run ouvert par
 * processPromptHeadless (src/index.ts, startRun) est clos par le finally avec
 * `runStatus`, initialisé à 'failed' et remis à 'completed' seulement sur le
 * chemin du tour LLM. La sortie anticipée de la branche slash ne le touche pas.
 *
 * Attendu : un slash réussi (code 0) laisse un run 'completed' ; un slash en
 * échec (code 1) laisse un run 'failed' (témoin qui doit rester vert).
 */
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeTmpDir, removeTestDir, repoScratchRoot } from '../helpers/tmp.js';

interface CliResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  runs: Array<{ runId: string; status: string; objective: string }>;
  llmBodies: string[];
}

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SENTINEL = 'CHASSE_9NOV_SLASH_LLM_SENTINEL';
const bodies: string[] = [];
let server: http.Server;
let port = 0;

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
  env.CODEBUDDY_AUDIT_DIR = path.join(homeDir, '.codebuddy');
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

function readRuns(runsDir: string): CliResult['runs'] {
  if (!fs.existsSync(runsDir)) return [];
  const runs: CliResult['runs'] = [];
  for (const dir of fs.readdirSync(runsDir)) {
    const summaryPath = path.join(runsDir, dir, 'summary.json');
    if (!fs.existsSync(summaryPath)) continue;
    const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8')) as {
      runId: string;
      status: string;
      objective: string;
    };
    runs.push({ runId: summary.runId, status: summary.status, objective: summary.objective });
  }
  return runs;
}

function runCli(prompt: string): Promise<CliResult> {
  const scratch = makeTmpDir('chasse-9nov-slash-run-', repoScratchRoot(repoRoot));
  const homeDir = path.join(scratch, 'home');
  const workDir = path.join(scratch, 'work');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });
  const args = [
    path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs'),
    path.join(repoRoot, 'src', 'index.ts'),
    '--prompt',
    prompt,
    '--api-key',
    'chasse-9nov-test-key',
    '--base-url',
    `http://127.0.0.1:${port}/v1`,
    '--model',
    'chasse-9nov-test-model',
    '--max-tool-rounds',
    '1',
    '--no-self-heal',
    // Pas de --ephemeral : c'est la condition du défaut (le run est ouvert).
    '--quiet',
    '--disabled-tools',
    '*',
    '--output-format',
    'text',
  ];
  const before = bodies.length;
  const child = spawn(process.execPath, args, {
    cwd: workDir,
    env: childEnv(homeDir),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`délai dépassé pour ${prompt}\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, 90_000);
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.once('error', (error) => {
      clearTimeout(timer);
      removeTestDir(scratch);
      reject(error);
    });
    child.once('close', (exitCode) => {
      clearTimeout(timer);
      const runs = readRuns(path.join(homeDir, '.codebuddy', 'runs'));
      const llmBodies = bodies.slice(before).filter((body) => body.includes(prompt));
      removeTestDir(scratch);
      resolve({ exitCode, stdout, stderr, runs, llmBodies });
    });
  });
}

function detail(result: CliResult): string {
  return `exit=${result.exitCode}\nruns=${JSON.stringify(result.runs)}\nstdout:\n${result.stdout.slice(0, 400)}\nstderr:\n${result.stderr.slice(0, 1200)}`;
}

describe('chasse 9/11 — run headless d une commande slash', () => {
  beforeAll(async () => {
    server = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        bodies.push(Buffer.concat(chunks).toString('utf8'));
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({
          id: 'chasse-9nov-probe',
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: 'chasse-9nov-test-model',
          choices: [{ index: 0, message: { role: 'assistant', content: SENTINEL }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }));
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('port du serveur local absent');
    port = address.port;
  });

  afterAll(async () => {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('/help réussi (code 0) : le run enregistré est completed', async () => {
    const result = await runCli('/help');
    expect(result.llmBodies, detail(result)).toEqual([]);
    expect(result.stdout, detail(result)).toContain('CODE BUDDY COMMANDS');
    expect(result.exitCode, detail(result)).toBe(0);
    expect(result.runs, detail(result)).toHaveLength(1);
    expect(result.runs[0]?.objective, detail(result)).toBe('headless prompt');
    expect(result.runs[0]?.status, detail(result)).toBe('completed');
  }, 180_000);

  it('témoin : commande inconnue (code 1) : le run enregistré est failed', async () => {
    const result = await runCli('/chasse-9nov-commande-absente');
    expect(result.llmBodies, detail(result)).toEqual([]);
    expect(result.exitCode, detail(result)).toBe(1);
    expect(result.runs, detail(result)).toHaveLength(1);
    expect(result.runs[0]?.status, detail(result)).toBe('failed');
  }, 180_000);
});
