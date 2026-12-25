import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { describe, expect, it } from 'vitest';

const fixtureRoot = path.resolve('.');

describe('headless provider billing end to end', () => {
  it.each([true, false])('sums cost across tool rounds and reports missing rates as estimates (complete=%s)', async (complete) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-cost-'));
    const workspace = path.join(home, 'workspace');
    fs.mkdirSync(workspace);
    fs.writeFileSync(path.join(workspace, 'fixture.txt'), 'read me');
    let calls = 0;
    let child: ChildProcess | undefined;
    const server = http.createServer(async (req, res) => {
      req.resume();
      if (!req.url?.includes('/chat/completions')) {
        res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[]}'); return;
      }
      calls++;
      const delta = calls === 1 ? { role: 'assistant', content: null, tool_calls: [{ index: 0, id: 'read-fixture', type: 'function',
        function: { name: 'view_file', arguments: '{"path":"fixture.txt"}' } }] } : { role: 'assistant', content: 'Done.' };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({ id: 'cost-test', model: 'qwen/qwen3-coder', choices: [{ index: 0, delta,
        finish_reason: calls === 1 ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 5,
        ...(calls === 1 ? { cost: 0.00873806 } : complete ? { cost: 0.0320812 } : {}) } })}\n\ndata: [DONE]\n\n`);
    });
    try {
      server.listen(0, '127.0.0.1'); await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing test port');
      const env = { ...process.env, HOME: home, USERPROFILE: home, CODEBUDDY_PROVIDER: 'grok',
        CODEBUDDY_DISABLE_MCP: 'true', CODEBUDDY_CKG_ENGINE: 'ts', NO_COLOR: '1', LOG_LEVEL: 'error',
        CODEBUDDY_SESSIONS_DIR: path.join(home, '.codebuddy/sessions'), CODEBUDDY_RUNS_DIR: path.join(home, '.codebuddy/runs') };
      delete env.FORCE_COLOR;
      child = spawn(process.execPath, [path.join(fixtureRoot, 'node_modules/tsx/dist/cli.mjs'), path.join(fixtureRoot, 'src/index.ts'),
        '-p', 'Read fixture.txt.', '--api-key', 'test-key', '--base-url', `http://127.0.0.1:${address.port}/v1`,
        '--model', 'qwen/qwen3-coder', '--max-tool-rounds', '3', '--no-self-heal', '--no-cache', '--output-format', 'json'],
      { cwd: workspace, env, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = ''; let stderr = '';
      child.stdout?.on('data', d => { stdout += String(d); }); child.stderr?.on('data', d => { stderr += String(d); });
      const [code] = await once(child, 'exit');
      expect(code, stderr).toBe(0);
      const result = JSON.parse(stdout.split('\n').find(line => line.startsWith('{"result"')) ?? '{}');
      expect(calls).toBe(2);
      expect(result.cost).toMatchObject({ estimated: !complete, pricing: complete ? 'reported' : 'unknown', billing: 'pay-per-use' });
      if (complete) expect(result.cost.total).toBeCloseTo(0.00873806 + 0.0320812, 10);
      expect(result.cost.total).toBeGreaterThan(0);
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);
});
