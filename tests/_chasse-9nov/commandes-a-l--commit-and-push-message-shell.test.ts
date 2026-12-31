/**
 * Chasse aux bugs 2026-11-09, zone commandes-a-l.
 *
 * `buddy git commit-and-push` (src/index.ts, handleCommitAndPushHeadless) colle
 * le message généré par le modèle tel quel dans `git commit -m "<message>"`,
 * exécuté par le shell de BashTool. Le comportement attendu : le commit garde
 * EXACTEMENT le texte généré, qu'il contienne des accents graves ou un `$`.
 *
 * Banc : le vrai CLI (tsx src/index.ts) contre un faux fournisseur
 * OpenAI-compatible sur 127.0.0.1, dans un dépôt Git jetable sans dépôt
 * distant (l'étape d'envoi échoue donc localement, sans réseau).
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const TSX_CLI = path.join(REPO_ROOT, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const CLI_ENTRY = path.join(REPO_ROOT, 'src', 'index.ts');
const SUBCOMMAND = 'commit-and-push';

function startFakeProvider(commitMessage: string): Promise<{ server: http.Server; port: number }> {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      if (req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ object: 'list', data: [] }));
        return;
      }
      let stream = false;
      try { stream = Boolean((JSON.parse(body) as { stream?: boolean }).stream); } catch { /* non JSON */ }
      const created = Math.floor(Date.now() / 1000);
      if (stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const chunk = (delta: Record<string, unknown>, finish: string | null) => `data: ${JSON.stringify({
          id: 'chatcmpl-chasse', object: 'chat.completion.chunk', created, model: 'qa-mock-model',
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`;
        res.write(chunk({ role: 'assistant', content: commitMessage }, null));
        res.write(chunk({}, 'stop'));
        res.end('data: [DONE]\n\n');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-chasse', object: 'chat.completion', created, model: 'qa-mock-model',
        choices: [{ index: 0, message: { role: 'assistant', content: commitMessage }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') { reject(new Error('Expected TCP address')); return; }
      resolve({ server, port: address.port });
    });
  });
}

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

async function runCommitAndPush(commitMessage: string): Promise<{
  subject: string; status: string; stdout: string; stderr: string; exitCode: number | null;
}> {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'cb-chasse-commit-msg-'));
  const repo = path.join(sandbox, 'repo');
  const childHome = path.join(sandbox, 'home');
  fs.mkdirSync(repo);
  fs.mkdirSync(childHome);
  const { server, port } = await startFakeProvider(commitMessage);
  try {
    git(repo, ['init', '-q']);
    git(repo, ['config', 'user.name', 'Chasse QA']);
    git(repo, ['config', 'user.email', 'chasse@example.invalid']);
    git(repo, ['config', 'commit.gpgsign', 'false']);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
    git(repo, ['add', 'a.txt']);
    git(repo, ['commit', '-q', '-m', 'initial']);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'two\n');

    const env: Record<string, string> = Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] =>
        typeof entry[1] === 'string' && entry[0] !== 'FORCE_COLOR' && entry[0] !== 'USD'
        // NODE_ENV=test rend le logger muet : on veut lire ce que le CLI affiche.
        && entry[0] !== 'NODE_ENV' && !entry[0].startsWith('VITEST')));
    Object.assign(env, {
      HOME: childHome,
      USERPROFILE: childHome,
      // Le bac à sable de l'espace de travail protège .git : sans approbation,
      // `git add .` s'arrête à sa frontière. CODEBUDDY_AUTO_CONFIRM est le
      // réglage opérateur documenté qui approuve l'escalade hors bac à sable.
      CODEBUDDY_AUTO_CONFIRM: 'true',
      CODEBUDDY_DISABLE_MCP: 'true',
      CODEBUDDY_HEADLESS: 'true',
      CODEBUDDY_REQUEST_TIMEOUT_MS: '5000',
      GIT_CONFIG_NOSYSTEM: '1',
      NO_COLOR: '1',
    });

    const result = await new Promise<{ exitCode: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [
        TSX_CLI, CLI_ENTRY, 'git', SUBCOMMAND,
        '--api-key', 'test-key',
        '--base-url', `http://127.0.0.1:${port}/v1`,
        '--model', 'qa-mock-model',
        '--max-tool-rounds', '1',
      ], { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      child.on('error', reject);
      child.on('close', (exitCode) => resolve({ exitCode, stdout, stderr }));
    });

    return {
      ...result,
      subject: git(repo, ['log', '-1', '--format=%B']).trim(),
      status: git(repo, ['status', '--porcelain']).replace(/\n$/, ''),
    };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
}

function diagnostic(run: Awaited<ReturnType<typeof runCommitAndPush>>): string {
  return `exit=${run.exitCode} status=[${run.status}]\nstdout:\n${run.stdout.slice(-1500)}\nstderr:\n${run.stderr.slice(-1500)}`;
}

describe('buddy git commit-and-push garde le message généré littéralement', () => {
  it('un message avec des accents graves produit un commit au texte exact', async () => {
    const message = 'fix(cli): guard `parseInt` result';
    const run = await runCommitAndPush(message);
    expect(run.subject, diagnostic(run)).toBe(message);
  }, 120_000);

  it('un message avec un $ n\'est pas développé par le shell', async () => {
    const message = 'fix: price in $USD';
    const run = await runCommitAndPush(message);
    expect(run.subject, diagnostic(run)).toBe(message);
  }, 120_000);
});
