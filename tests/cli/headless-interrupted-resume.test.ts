import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { describe, expect, it } from 'vitest';

const fixtureRoot = path.resolve('.');

describe('headless interruption recovery', () => {
  it.each(['separate', 'equals'])('durably saves the transcript before effects (edit permission syntax=%s)', async (permissionSyntax) => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'headless-interrupted-'));
    const workspace = path.join(home, 'workspace');
    fs.mkdirSync(workspace);
    const children: ChildProcess[] = [];
    let calls = 0;
    let stdout = '';
    const requests: string[] = [];
    let resumedContext = '';
    let nextRequest!: () => void;
    const reachedNextRequest = new Promise<void>((resolve) => { nextRequest = resolve; });
    const server = http.createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      if (!req.url?.includes('/chat/completions')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"data":[]}');
        return;
      }
      requests.push(body);
      calls++;
      if (calls === 2) { nextRequest(); return; } // Own child is killed while waiting here.
      const message = calls === 1
        ? { role: 'assistant', content: null, tool_calls: [{ index: 0, id: 'checkpoint-call', type: 'function', function: {
          name: 'create_file', arguments: JSON.stringify({ path: 'checkpoint.txt', content: 'READY' }),
        } }] }
        : { role: 'assistant', content: 'Resumed.' };
      if (calls > 2) resumedContext = body;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({ id: 'interruption-test', object: 'chat.completion.chunk', model: 'qa-mock-model',
        choices: [{ index: 0, delta: message, finish_reason: calls === 1 ? 'tool_calls' : 'stop' }],
        usage: { prompt_tokens: 20, completion_tokens: 5 } })}\n\ndata: [DONE]\n\n`);
    });
    let stderr = '';
    try {
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing test port');
      const run = (resume = false): ChildProcess => {
        const env = { ...process.env, HOME: home, USERPROFILE: home, CODEBUDDY_PROVIDER: 'grok',
          CODEBUDDY_DISABLE_MCP: 'true', CODEBUDDY_CKG_ENGINE: 'ts', NO_COLOR: '1',
          CODEBUDDY_SESSIONS_DIR: path.join(home, '.codebuddy/sessions'),
          CODEBUDDY_RUNS_DIR: path.join(home, '.codebuddy/runs'), LOG_LEVEL: 'error' };
        delete env.FORCE_COLOR;
        const child = spawn(process.execPath, [path.join(fixtureRoot, 'node_modules/tsx/dist/cli.mjs'),
          path.join(fixtureRoot, 'src/index.ts'), '-p', resume ? 'Continue our task.' : 'Remember HARBOR-47 and quantity 7. Create checkpoint.txt containing READY, then continue.',
          '--api-key', 'test-key', '--base-url', `http://127.0.0.1:${address.port}/v1`,
          '--model', 'qa-mock-model', '--max-tool-rounds', '3', '--no-self-heal', '--no-cache',
          ...(permissionSyntax === 'separate' ? ['--permission-mode', 'acceptEdits'] : ['--permission-mode=acceptEdits']), '--output-format', 'json',
          ...(resume ? ['--continue'] : [])], { cwd: workspace, env, stdio: ['ignore', 'pipe', 'pipe'] });
        child.stderr?.on('data', (data) => { stderr += String(data); });
        child.stdout?.on('data', data => { stdout += String(data); });
        children.push(child);
        return child;
      };
      const first = run();
      await Promise.race([reachedNextRequest, new Promise<never>((_, reject) => {
        first.once('exit', (code) => reject(new Error(`Premature CLI exit ${code}: ${stderr}`)));
      })]);
      expect(fs.existsSync(path.join(workspace, 'checkpoint.txt')), JSON.stringify({ stderr, stdout, messages: requests.map(body => JSON.parse(body).messages.slice(-3)) })).toBe(true);
      expect(fs.readFileSync(path.join(workspace, 'checkpoint.txt'), 'utf8')).toBe('READY');
      first.kill('SIGKILL');
      await once(first, 'exit');
      const resumed = run(true);
      const [code] = await once(resumed, 'exit');
      expect(code, stderr).toBe(0);
      const transcript = JSON.parse(resumedContext).messages;
      expect(transcript.some((m: { role: string; content: string }) => m.role === 'user' && m.content.includes('HARBOR-47'))).toBe(true);
      expect(transcript.some((m: { role: string; tool_calls?: { id: string }[] }) => m.role === 'assistant' && m.tool_calls?.some(c => c.id === 'checkpoint-call'))).toBe(true);
      expect(transcript.some((m: { role: string; tool_call_id?: string }) => m.role === 'tool' && m.tool_call_id === 'checkpoint-call')).toBe(true);
    } finally {
      for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
      fs.rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);
});
