import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { removeTestDir, repoScratchRoot } from '../../helpers/tmp.js';

// Vérification de la doc du 21/11 : `buddy dev explain` affichait
// « Sorry, I encountered an error: … 404 … » et sortait pourtant en code 0.
const repoRoot = process.cwd();
const tsxCli = path.join(repoRoot, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const CHILD_TIMEOUT_MS = 45_000;
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) removeTestDir(root);
});

function failingProvider(): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    req.resume();
    res.writeHead(404, { 'content-type': 'application/json', connection: 'close' });
    res.end(JSON.stringify({ error: { message: "model 'missing-model' not found" } }));
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function runExplain(port: number, home: string, cwd: string): Promise<{ exitCode: number | null; output: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [tsxCli, path.join(repoRoot, 'src', 'index.ts'), 'dev', 'explain'], {
      cwd,
      env: {
        ...process.env,
        GROK_API_KEY: 'explain-test-key',
        GROK_BASE_URL: `http://127.0.0.1:${port}/v1`,
        GROK_MODEL: 'missing-model',
        CODEBUDDY_PROVIDER: 'grok',
        CODEBUDDY_DISABLE_MCP: 'true',
        HOME: home,
        USERPROFILE: home,
        LOG_LEVEL: 'error',
        NO_COLOR: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), CHILD_TIMEOUT_MS);
    child.stdout.on('data', (chunk) => { output += chunk; });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.once('error', reject);
    child.once('exit', (exitCode) => {
      clearTimeout(timer);
      resolve({ exitCode, output });
    });
  });
}

describe('buddy dev explain exit code', () => {
  it('exits 1 when the model turn fails', async () => {
    const root = fs.mkdtempSync(path.join(repoScratchRoot(repoRoot), 'dev-explain-'));
    roots.push(root);
    const cwd = path.join(root, 'toy');
    fs.mkdirSync(cwd, { recursive: true });
    fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ name: 'toy', private: true }));
    const server = await failingProvider();
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Expected TCP server address');
      const result = await runExplain(address.port, path.join(root, 'home'), cwd);
      expect(result.output).toContain('Sorry, I encountered an error');
      expect(result.exitCode, result.output).toBe(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, CHILD_TIMEOUT_MS + 15_000);
});
