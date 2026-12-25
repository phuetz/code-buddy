/**
 * Banc Hermes 20/10, lot 3 : 281 fichiers laissés dans `.codebuddy/` du projet
 * sur 32 essais `-p` (tool-results, learning, skill-candidates,
 * session-metrics.json, lesson-candidates.json, HANDOFF.md). Hermes : aucun.
 * Une exécution `-p` ne laisse rien dans le projet hors ce qui est demandé ;
 * `CODEBUDDY_HEADLESS_PROJECT_STATE=true` rétablit ces écritures.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { describe, expect, it } from 'vitest';
import { repoScratchRoot } from '../helpers/tmp.js';
import { inOwnProcessGroup, killCliGroup } from '../helpers/cli-process.js';

const repo = path.resolve('.');
const qa = repoScratchRoot(repo);

async function runHeadless(extraEnv: Record<string, string>): Promise<{ workspace: string; root: string; requests: number; stdout: string }> {
  fs.mkdirSync(qa, { recursive: true });
  const root = fs.mkdtempSync(path.join(qa, 'headless-state-'));
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'project');
  fs.mkdirSync(home); fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, 'README.md'), 'hello\n');
  let main = 0; let requests = 0;
  const server = http.createServer(async (req, res) => {
    const parts: Buffer[] = [];
    for await (const part of req) parts.push(Buffer.from(part));
    if (!req.url?.includes('/chat/completions')) {
      res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[]}'); return;
    }
    requests++;
    const body = JSON.parse(Buffer.concat(parts).toString()) as { messages: Array<{ role: string; content: unknown }> };
    const system = String(body.messages.find(m => m.role === 'system')?.content ?? '');
    const isMain = Array.isArray((body as { tools?: unknown[] }).tools) && system.length > 0 && !/extract/i.test(system.slice(0, 200));
    let delta: Record<string, unknown> = { role: 'assistant', content: 'README.md contains hello.' };
    if (isMain) {
      main++;
      const calls = [
        ['view_file', { path: 'README.md' }],
        ['bash', { command: 'echo one' }],
        ['view_file', { path: 'README.md' }],
        ['bash', { command: 'echo two' }],
      ] as const;
      const next = calls[main - 1];
      if (next) delta = { role: 'assistant', content: null, tool_calls: [{ index: 0, id: `call-${main}`, type: 'function', function: { name: next[0], arguments: JSON.stringify(next[1]) } }] };
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`data: ${JSON.stringify({ id: 'state-test', model: 'qwen/qwen3-coder', choices: [{ index: 0, delta,
      finish_reason: delta.tool_calls ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 5 } })}\n\ndata: [DONE]\n\n`);
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing port');
  const env = { ...process.env, HOME: home, USERPROFILE: home, CODEBUDDY_PROVIDER: 'grok',
    CODEBUDDY_DISABLE_MCP: 'true', CODEBUDDY_CKG_ENGINE: 'ts', NO_COLOR: '1', LOG_LEVEL: 'error',
    CODEBUDDY_LEARNING_AGENT: 'true', NODE_ENV: 'production', ...extraEnv };
  delete env.FORCE_COLOR; delete env.VITEST; delete env.CODEBUDDY_SESSIONS_DIR; delete env.CODEBUDDY_RUNS_DIR;
  const child = spawn(process.execPath, [path.join(repo, 'node_modules/tsx/dist/cli.mjs'), path.join(repo, 'src/index.ts'),
    '-p', 'Lis README.md, lance echo one puis echo two, et dis ce que contient README.md.', '--api-key', 'fixture',
    '--base-url', `http://127.0.0.1:${address.port}/v1`, '--model', 'qwen/qwen3-coder', '--permission-mode', 'acceptEdits',
    '--max-tool-rounds', '8', '--no-self-heal', '--no-cache', '--output-format', 'json'],
  inOwnProcessGroup({ cwd: workspace, env, stdio: ['ignore', 'pipe', 'pipe'] as const }));
  // This starts the real CLI with tsx; compilation and startup compete with
  // the full test suite. Keep a watchdog without cutting off a busy worker.
  // tsx runs the CLI in a child node process: kill the whole group, not only tsx.
  const deadline = setTimeout(() => killCliGroup(child), 120_000);
  let stdout = '';
  child.stdout?.on('data', d => { stdout += String(d); }); child.stderr?.on('data', d => { stdout += String(d); });
  await once(child, 'exit');
  clearTimeout(deadline); killCliGroup(child);
  server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
  return { workspace, root, requests, stdout };
}

function projectState(workspace: string): string[] {
  const dir = path.join(workspace, '.codebuddy');
  if (!fs.existsSync(dir)) return [];
  return (fs.readdirSync(dir, { recursive: true }) as string[]).map(String)
    .filter(name => fs.statSync(path.join(dir, name)).isFile()).sort();
}

describe('buddy -p leaves the user project clean', () => {
  it('writes no .codebuddy/ state into the project', async () => {
    const run = await runHeadless({});
    try {
      expect(run.stdout).toContain('README.md contains hello.');
      expect(projectState(run.workspace), run.stdout).toEqual([]);
    } finally {
      fs.rmSync(run.root, { recursive: true, force: true });
    }
  }, 150_000);

  it('restores the project writes on explicit request', async () => {
    const run = await runHeadless({ CODEBUDDY_HEADLESS_PROJECT_STATE: 'true' });
    try {
      expect(projectState(run.workspace).some(name => name.startsWith('tool-results')), run.stdout).toBe(true);
    } finally {
      fs.rmSync(run.root, { recursive: true, force: true });
    }
  }, 150_000);
});
